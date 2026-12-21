import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import {
  _electron,
  chromium,
  expect,
  test,
  type Browser,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { resolveDesktopPrefsPath } from '../../src/electron/paths.js';
import { isProcessAlive, readWriterLock } from '../../src/server/lock.js';
import {
  canonicalizePathForFingerprint,
  getPackageRootDir,
  resolveWriterLockPath,
} from '../../src/server/paths.js';
import type { DebugStateResponse } from '../../src/server/routes/debug.js';
import type {
  DesktopAuthCompletedPayload,
  TrayMenuAction,
  TrayMenuState,
} from '../../src/shared/desktop.js';
import { startFakeDriveServer, type FakeDriveServer } from '../helpers/fakeDriveServer.js';
import { createTempHomeDir, removeTempDir } from '../helpers/serverTestEnv.js';
import {
  attachPageErrorGuards,
  waitForWorkspaceIdle,
  type PageErrorGuard,
} from './helpers.js';

const require = createRequire(import.meta.url);
const ELECTRON_BINARY = require('electron') as string;
const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const REPO_ROOT = getPackageRootDir();
const DIST_ELECTRON_MAIN = path.join(REPO_ROOT, 'dist', 'electron', 'main.js');
const DIST_PRELOAD = path.join(REPO_ROOT, 'dist', 'electron', 'preload.cjs');
const DIST_TRAY_PRELOAD = path.join(REPO_ROOT, 'dist', 'electron', 'trayPreload.cjs');
const DIST_SERVER = path.join(REPO_ROOT, 'dist', 'server', 'index.js');
const DIST_WEB_INDEX = path.join(REPO_ROOT, 'dist', 'index.html');

interface TrayMenuBridge {
  onState(callback: (state: TrayMenuState) => void): () => void;
  invokeAction(action: TrayMenuAction): void;
  dismiss(): void;
}

declare global {
  interface Window {
    tsubasaTrayMenu?: TrayMenuBridge;
    __s55AuthEvents?: DesktopAuthCompletedPayload[];
    __s55UnsubscribeAuth?: () => void;
  }
}

function normalizePathForCompare(targetPath: string): string {
  return canonicalizePathForFingerprint(targetPath);
}

function assertOutsideRepoRoot(targetPath: string, label: string): void {
  const normalizedTarget = normalizePathForCompare(targetPath);
  const normalizedRoot = normalizePathForCompare(REPO_ROOT).replace(/[\\/]+$/, '');
  if (
    normalizedTarget === normalizedRoot ||
    normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`)
  ) {
    throw new Error(`Refusing to use ${label} inside repository root: ${targetPath}`);
  }
}

function buildIsolatedElectronEnv(overrides: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') {
      env[key] = value;
    }
  }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('TSUBASA_') ||
      key === 'PORT' ||
      key === 'ELECTRON_RUN_AS_NODE' ||
      key === 'NODE_OPTIONS'
    ) {
      delete env[key];
    }
  }
  for (const [key, value] of Object.entries(overrides)) {
    env[key] = value;
  }
  return env;
}

async function allocateUnusedLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate unused loopback port')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function waitForChildExit(
  child: ChildProcess,
  timeoutMs = 15_000
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return raceWithTimeout(
    new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    }),
    timeoutMs,
    `child pid ${String(child.pid)} exit`
  );
}

async function waitForProcessDead(pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Process pid ${pid} remained alive after ${timeoutMs}ms`);
}

async function waitForWriterLock(homeDir: string, timeoutMs = 15_000) {
  const lockPath = resolveWriterLockPath(homeDir);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lock = readWriterLock(lockPath);
    if (lock && Number.isInteger(lock.pid) && typeof lock.port === 'number') {
      return lock;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for writer.lock at ${lockPath}`);
}

async function waitForElectronPages(
  electronApp: ElectronApplication,
  expectedServerOrigin: string,
  timeoutMs = 20_000
): Promise<{ mainPage: Page; trayPage: Page }> {
  const proc = electronApp.process();
  let exitedEarly: string | null = null;
  const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
    exitedEarly = `Electron exited before targets were ready (code=${String(code)}, signal=${String(signal)})`;
  };
  proc.once('exit', onExit);

  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (exitedEarly) {
        throw new Error(exitedEarly);
      }
      const pages = electronApp.windows();
      const mainPage = pages.find((page) => page.url().startsWith(expectedServerOrigin));
      const trayPage = pages.find((page) => page.url().startsWith('data:text/html'));
      if (mainPage && trayPage) {
        return { mainPage, trayPage };
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    const urls = electronApp.windows().map((page) => page.url());
    throw new Error(
      `Timed out waiting for Electron main (${expectedServerOrigin}) and tray (data:text/html) targets. Found: ${JSON.stringify(urls)}`
    );
  } finally {
    proc.off('exit', onExit);
  }
}

async function waitForCdpEndpoint(
  cdpPort: number,
  child: ChildProcess,
  timeoutMs = 20_000
): Promise<string> {
  const endpoint = `http://127.0.0.1:${cdpPort}`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Electron exited before CDP endpoint ${endpoint} became ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)})`
      );
    }
    try {
      const res = await fetch(`${endpoint}/json/version`, {
        signal: AbortSignal.timeout(500),
      });
      if (res.ok) {
        await res.body?.cancel().catch(() => {});
        return endpoint;
      }
      await res.body?.cancel().catch(() => {});
    } catch {
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      continue;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for Electron CDP endpoint ${endpoint}`);
}

async function waitForCdpPages(
  browser: Browser,
  expectedServerOrigin: string,
  timeoutMs = 20_000
): Promise<{ mainPage: Page; trayPage: Page }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pages = browser.contexts().flatMap((context) => context.pages());
    const mainPage = pages.find((page) => page.url().startsWith(expectedServerOrigin));
    const trayPage = pages.find((page) => page.url().startsWith('data:text/html'));
    if (mainPage && trayPage) {
      return { mainPage, trayPage };
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  const urls = browser
    .contexts()
    .flatMap((context) => context.pages())
    .map((page) => page.url());
  throw new Error(
    `Timed out waiting for CDP targets (${expectedServerOrigin} and data:text/html). Found: ${JSON.stringify(urls)}`
  );
}

function seedOAuthClientFixture(
  fakeDrive: FakeDriveServer,
  homeDir: string,
  accountId: string,
  email: string,
  displayName: string,
  authCode: string
): { email: string; displayName: string } {
  const fakeAcc = fakeDrive.addAccount({
    accountId,
    email,
    displayName,
    quotaLimitBytes: QUOTA_15GB,
  });
  fakeDrive.issueAuthCode(authCode, {
    email: fakeAcc.email,
    clientId: fakeAcc.clientId,
    accessToken: fakeAcc.accessToken,
    refreshToken: fakeAcc.refreshToken,
  });

  const oauthsDir = path.join(homeDir, '.oauths');
  fs.mkdirSync(oauthsDir, { recursive: true });
  fs.writeFileSync(
    path.join(oauthsDir, `${accountId}.json`),
    JSON.stringify({
      installed: {
        client_id: fakeAcc.clientId,
        client_secret: fakeAcc.clientSecret,
        redirect_uris: ['http://localhost'],
      },
    }),
    'utf8'
  );
  return { email: fakeAcc.email, displayName };
}

test.describe('S5-5: Isolated Electron CDP smoke', () => {
  let fakeDrive: FakeDriveServer | undefined;
  const activeApps = new Set<{ app: ElectronApplication; proc: ChildProcess }>();
  const activeChildren = new Set<ChildProcess>();
  const activeCdpBrowsers = new Set<Browser>();
  const trackedServerPids = new Set<number>();
  const tempDirs: string[] = [];

  function allocTempDir(prefix: string): string {
    const dir = createTempHomeDir(prefix);
    assertOutsideRepoRoot(dir, prefix);
    tempDirs.push(dir);
    return dir;
  }

  function trackApp(app: ElectronApplication): ElectronApplication {
    activeApps.add({ app, proc: app.process() });
    return app;
  }

  function trackChild(child: ChildProcess): ChildProcess {
    activeChildren.add(child);
    return child;
  }

  function trackCdpBrowser(browser: Browser): Browser {
    activeCdpBrowsers.add(browser);
    return browser;
  }

  test.beforeAll(async () => {
    const requiredArtifacts = [
      ELECTRON_BINARY,
      DIST_ELECTRON_MAIN,
      DIST_PRELOAD,
      DIST_TRAY_PRELOAD,
      DIST_SERVER,
      DIST_WEB_INDEX,
    ];
    for (const artifactPath of requiredArtifacts) {
      if (!fs.existsSync(artifactPath)) {
        throw new Error(
          `Missing required artifact at ${artifactPath}. Build web, server, and electron outputs first.`
        );
      }
    }
    fakeDrive = await startFakeDriveServer();
  });

  test.beforeEach(() => {
    fakeDrive?.reset();
  });

  test.afterEach(async () => {
    for (const browser of Array.from(activeCdpBrowsers)) {
      await browser.close().catch(() => {});
    }
    activeCdpBrowsers.clear();

    for (const { app, proc } of Array.from(activeApps)) {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          await raceWithTimeout(app.close(), 8_000, 'electronApp.close()');
        } catch {
          proc.kill('SIGKILL');
          await waitForChildExit(proc, 5_000).catch(() => {});
        }
      }
    }
    activeApps.clear();

    for (const child of Array.from(activeChildren)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForChildExit(child, 5_000).catch(() => {});
      }
    }
    activeChildren.clear();

    for (const pid of Array.from(trackedServerPids)) {
      if (isProcessAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          void 0;
        }
        await waitForProcessDead(pid, 5_000).catch(() => {});
      }
    }
    trackedServerPids.clear();

    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      await removeTempDir(dir);
    }
  });

  test.afterAll(async () => {
    await fakeDrive?.close();
  });

  test('runs sandboxed preload, IPC roundtrips, lease preemption, tray actions, and clean before-quit teardown', async () => {
    if (!fakeDrive) {
      throw new Error('Fake Drive server not initialized');
    }

    const homeDir = allocTempDir('tsubasa-e2e-el-home-');
    const userDataDir = allocTempDir('tsubasa-e2e-el-ud-');
    const port = await allocateUnusedLoopbackPort();
    const serverUrl = `http://127.0.0.1:${port}`;

    const seededOAuth = seedOAuthClientFixture(
      fakeDrive,
      homeDir,
      'electron-oauth-acc',
      'electron-oauth@example.com',
      'Electron Linked Account',
      'electron-smoke-oauth-code'
    );

    const electronApp = trackApp(
      await _electron.launch({
        args: [DIST_ELECTRON_MAIN],
        cwd: REPO_ROOT,
        env: buildIsolatedElectronEnv({
          TSUBASA_HOME: homeDir,
          TSUBASA_ELECTRON_USER_DATA: userDataDir,
          TSUBASA_NO_ERROR_DIALOG: '1',
          TSUBASA_DEBUG: '1',
          TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
          TSUBASA_DRIVE_RETRY_SCALE: '0.01',
          PORT: String(port),
        }),
      })
    );

    let mainGuard: PageErrorGuard | undefined;
    let trayGuard: PageErrorGuard | undefined;
    try {
      const actualUserData = await electronApp.evaluate(({ app }) => app.getPath('userData'));
      expect(normalizePathForCompare(actualUserData)).toBe(normalizePathForCompare(userDataDir));

      const lock = await waitForWriterLock(homeDir);
      trackedServerPids.add(lock.pid);
      expect(lock.port).toBe(port);
      expect(isProcessAlive(lock.pid)).toBe(true);

      const { mainPage, trayPage } = await waitForElectronPages(electronApp, serverUrl);
      mainGuard = attachPageErrorGuards(mainPage);
      trayGuard = attachPageErrorGuards(trayPage);

      await waitForWorkspaceIdle(mainPage, { errorGuard: mainGuard });

      const initialViewport = await mainPage.evaluate(() => ({
        width: window.innerWidth,
        height: window.innerHeight,
      }));
      expect(initialViewport.width).toBeGreaterThan(0);
      expect(initialViewport.width * 9).toBe(initialViewport.height * 16);

      const bridgeInfo = await mainPage.evaluate(() => ({
        isElectron: window.tsubasaDesktop?.isElectron,
        hasSetTitle: typeof window.tsubasaDesktop?.setTitle === 'function',
        hasGetTheme: typeof window.tsubasaDesktop?.getThemeChoice === 'function',
        hasSetTheme: typeof window.tsubasaDesktop?.setThemeChoice === 'function',
        hasIsElevated: typeof window.tsubasaDesktop?.isElevated === 'function',
        hasOnAuthCompleted: typeof window.tsubasaDesktop?.onAuthCompleted === 'function',
        hasNodeRequire: typeof (globalThis as Record<string, unknown>).require !== 'undefined',
      }));
      expect(bridgeInfo).toEqual({
        isElectron: true,
        hasSetTitle: true,
        hasGetTheme: true,
        hasSetTheme: true,
        hasIsElevated: true,
        hasOnAuthCompleted: true,
        hasNodeRequire: false,
      });

      const readMainBaseWindowState = () =>
        electronApp.evaluate(({ BaseWindow, BrowserWindow }) => {
          const baseWin = BaseWindow.getAllWindows().find((w) => !(w instanceof BrowserWindow));
          if (!baseWin) {
            return null;
          }
          return {
            title: baseWin.getTitle(),
            visible: baseWin.isVisible(),
          };
        });

      const targetTitle = 'S5-5 Smoke Title';
      await mainPage.evaluate((nextTitle) => {
        window.tsubasaDesktop?.setTitle(nextTitle);
      }, targetTitle);
      await expect
        .poll(async () => (await readMainBaseWindowState())?.title)
        .toBe(targetTitle);

      const trayBridgeReady = await trayPage.evaluate(() => ({
        hasOnState: typeof window.tsubasaTrayMenu?.onState === 'function',
        hasInvokeAction: typeof window.tsubasaTrayMenu?.invokeAction === 'function',
        hasDismiss: typeof window.tsubasaTrayMenu?.dismiss === 'function',
      }));
      expect(trayBridgeReady).toEqual({
        hasOnState: true,
        hasInvokeAction: true,
        hasDismiss: true,
      });

      const prefsPath = resolveDesktopPrefsPath(homeDir);
      await mainPage.evaluate(() => {
        window.tsubasaDesktop?.setThemeChoice('dark');
      });
      await expect
        .poll(() => mainPage.evaluate(() => window.tsubasaDesktop?.getThemeChoice()))
        .toBe('dark');
      await expect
        .poll(() => {
          if (!fs.existsSync(prefsPath)) return null;
          return JSON.parse(fs.readFileSync(prefsPath, 'utf8')) as { themeChoice?: string };
        })
        .toEqual({ themeChoice: 'dark' });
      await expect
        .poll(() => trayPage.evaluate(() => document.documentElement.dataset.theme))
        .toBe('dark');

      await mainPage.evaluate(() => {
        window.tsubasaDesktop?.setThemeChoice('light');
      });
      await expect
        .poll(() => mainPage.evaluate(() => window.tsubasaDesktop?.getThemeChoice()))
        .toBe('light');
      await expect
        .poll(() => JSON.parse(fs.readFileSync(prefsPath, 'utf8')) as { themeChoice?: string })
        .toEqual({ themeChoice: 'light' });
      await expect
        .poll(() => trayPage.evaluate(() => document.documentElement.dataset.theme))
        .toBe('light');

      const elevatedValue = await mainPage.evaluate(async () => {
        if (!window.tsubasaDesktop?.isElevated) {
          throw new Error('window.tsubasaDesktop.isElevated is missing');
        }
        return window.tsubasaDesktop.isElevated();
      });
      expect(typeof elevatedValue).toBe('boolean');

      await mainPage.evaluate(() => {
        window.__s55AuthEvents = [];
        window.__s55UnsubscribeAuth = window.tsubasaDesktop?.onAuthCompleted((payload) => {
          window.__s55AuthEvents?.push(payload);
        });
      });

      const cbRes = await fetch(
        `${serverUrl}/api/auth/callback?code=electron-smoke-oauth-code&state=electron-oauth-acc`,
        { redirect: 'manual' }
      );
      expect(cbRes.status).toBe(302);
      await cbRes.body?.cancel().catch(() => {});

      await expect
        .poll(() => mainPage.evaluate(() => window.__s55AuthEvents ?? []))
        .toEqual([
          {
            authGeneration: expect.stringMatching(/.+/),
            seq: 1,
            account: seededOAuth.email,
            poolId: 1,
            conflicts: 0,
          },
        ]);
      await expect(mainPage.locator('aside').getByText(seededOAuth.displayName)).toBeVisible();

      await mainPage.evaluate(() => {
        window.__s55UnsubscribeAuth?.();
        delete window.__s55UnsubscribeAuth;
        delete window.__s55AuthEvents;
      });

      const fetchDebugState = async (): Promise<DebugStateResponse> => {
        const res = await fetch(`${serverUrl}/api/debug/state`);
        expect(res.status).toBe(200);
        return (await res.json()) as DebugStateResponse;
      };

      await expect
        .poll(async () => (await fetchDebugState()).serverCore.activeInstanceLease?.ownerKind)
        .toBe('electron');
      const initialLease = (await fetchDebugState()).serverCore.activeInstanceLease;
      expect(initialLease).not.toBeNull();
      const initialElectronInstanceId = initialLease!.instanceId;

      const releaseRes = await fetch(`${serverUrl}/api/instance/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: initialElectronInstanceId }),
      });
      expect(releaseRes.status).toBe(200);

      const browserClaimRes = await fetch(`${serverUrl}/api/instance/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instanceId: 's5-5-browser-lease',
          ownerKind: 'browser',
        }),
      });
      expect(browserClaimRes.status).toBe(200);
      expect((await fetchDebugState()).serverCore.activeInstanceLease).toMatchObject({
        instanceId: 's5-5-browser-lease',
        ownerKind: 'browser',
      });

      await mainGuard.race(mainPage.reload());
      await waitForWorkspaceIdle(mainPage, { errorGuard: mainGuard });

      await expect
        .poll(async () => (await fetchDebugState()).serverCore.activeInstanceLease?.ownerKind)
        .toBe('electron');
      const preemptedLease = (await fetchDebugState()).serverCore.activeInstanceLease;
      expect(preemptedLease).not.toBeNull();
      expect(preemptedLease!.ownerKind).toBe('electron');
      expect(preemptedLease!.instanceId).not.toBe('s5-5-browser-lease');

      const browserHeartbeatRes = await fetch(`${serverUrl}/api/instance/heartbeat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: 's5-5-browser-lease' }),
      });
      expect(browserHeartbeatRes.status).toBe(409);
      const browserHeartbeatBody = (await browserHeartbeatRes.json()) as { ownerKind?: string };
      expect(browserHeartbeatBody.ownerKind).toBe('electron');

      const hiddenResult = await electronApp.evaluate(({ BaseWindow, BrowserWindow }) => {
        const baseWin = BaseWindow.getAllWindows().find((w) => !(w instanceof BrowserWindow));
        if (!baseWin) {
          throw new Error('Main BaseWindow not found');
        }
        baseWin.hide();
        return baseWin.isVisible();
      });
      expect(hiddenResult).toBe(false);

      await trayPage.locator('button[data-action="show"]').click();
      await expect
        .poll(async () => (await readMainBaseWindowState())?.visible)
        .toBe(true);

      mainGuard.assertNoErrors();
      trayGuard.assertNoErrors();

      const exitPromise = waitForChildExit(electronApp.process(), 15_000);
      await trayPage.locator('button[data-action="quit"]').click();
      const exitResult = await exitPromise;
      expect(exitResult.code).toBe(0);

      await waitForProcessDead(lock.pid, 10_000);
      expect(isProcessAlive(lock.pid)).toBe(false);
      expect(fs.existsSync(resolveWriterLockPath(homeDir))).toBe(false);
    } finally {
      trayGuard?.dispose();
      mainGuard?.dispose();
    }
  });

  test('TSUBASA_ELECTRON_USER_DATA isolates single-instance locks and supports concurrent --remote-debugging-port CDP', async () => {
    if (!fakeDrive) {
      throw new Error('Fake Drive server not initialized');
    }

    const homeA = allocTempDir('tsubasa-e2e-el-isoA-home-');
    const userDataA = allocTempDir('tsubasa-e2e-el-isoA-ud-');
    const portA = await allocateUnusedLoopbackPort();
    const serverUrlA = `http://127.0.0.1:${portA}`;

    const appA = trackApp(
      await _electron.launch({
        args: [DIST_ELECTRON_MAIN],
        cwd: REPO_ROOT,
        env: buildIsolatedElectronEnv({
          TSUBASA_HOME: homeA,
          TSUBASA_ELECTRON_USER_DATA: userDataA,
          TSUBASA_NO_ERROR_DIALOG: '1',
          TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
          TSUBASA_DRIVE_RETRY_SCALE: '0.01',
          PORT: String(portA),
        }),
      })
    );

    const lockA = await waitForWriterLock(homeA);
    trackedServerPids.add(lockA.pid);
    const { trayPage: trayPageA } = await waitForElectronPages(appA, serverUrlA);

    const homeB = allocTempDir('tsubasa-e2e-el-isoB-home-');
    const portB = await allocateUnusedLoopbackPort();
    const duplicateB = trackChild(
      spawn(ELECTRON_BINARY, [DIST_ELECTRON_MAIN], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: buildIsolatedElectronEnv({
          TSUBASA_HOME: homeB,
          TSUBASA_ELECTRON_USER_DATA: userDataA,
          TSUBASA_NO_ERROR_DIALOG: '1',
          TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
          TSUBASA_DRIVE_RETRY_SCALE: '0.01',
          PORT: String(portB),
        }),
      })
    );
    const duplicateBExit = await waitForChildExit(duplicateB, 10_000);
    expect(duplicateBExit.code).toBe(0);
    expect(fs.existsSync(resolveWriterLockPath(homeB))).toBe(false);

    const healthARes = await fetch(`${serverUrlA}/api/health`);
    expect(healthARes.status).toBe(200);
    await healthARes.body?.cancel().catch(() => {});

    const homeC = allocTempDir('tsubasa-e2e-el-isoC-home-');
    const userDataC = allocTempDir('tsubasa-e2e-el-isoC-ud-');
    const portC = await allocateUnusedLoopbackPort();
    const cdpPortC = await allocateUnusedLoopbackPort();
    const serverUrlC = `http://127.0.0.1:${portC}`;

    const procC = trackChild(
      spawn(ELECTRON_BINARY, [DIST_ELECTRON_MAIN, `--remote-debugging-port=${cdpPortC}`], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: buildIsolatedElectronEnv({
          TSUBASA_HOME: homeC,
          TSUBASA_ELECTRON_USER_DATA: userDataC,
          TSUBASA_NO_ERROR_DIALOG: '1',
          TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
          TSUBASA_DRIVE_RETRY_SCALE: '0.01',
          PORT: String(portC),
        }),
      })
    );

    const lockC = await waitForWriterLock(homeC);
    trackedServerPids.add(lockC.pid);
    expect(lockC.port).toBe(portC);
    expect(lockC.pid).not.toBe(lockA.pid);

    const cdpEndpoint = await waitForCdpEndpoint(cdpPortC, procC);
    const cdpBrowser = trackCdpBrowser(await chromium.connectOverCDP(cdpEndpoint));
    const { mainPage: mainPageC, trayPage: trayPageC } = await waitForCdpPages(
      cdpBrowser,
      serverUrlC
    );

    const cMainGuard = attachPageErrorGuards(mainPageC);
    const cTrayGuard = attachPageErrorGuards(trayPageC);
    try {
      await waitForWorkspaceIdle(mainPageC, { errorGuard: cMainGuard });
      const cIsElectron = await mainPageC.evaluate(() => window.tsubasaDesktop?.isElectron);
      expect(cIsElectron).toBe(true);
      const cHasTrayApi = await trayPageC.evaluate(
        () => typeof window.tsubasaTrayMenu?.invokeAction === 'function'
      );
      expect(cHasTrayApi).toBe(true);

      cMainGuard.assertNoErrors();
      cTrayGuard.assertNoErrors();

      const exitCPromise = waitForChildExit(procC, 15_000);
      await trayPageC.locator('button[data-action="quit"]').click();
      const exitC = await exitCPromise;
      expect(exitC.code).toBe(0);
    } finally {
      cTrayGuard.dispose();
      cMainGuard.dispose();
      await cdpBrowser.close().catch(() => {});
      activeCdpBrowsers.delete(cdpBrowser);
    }

    await waitForProcessDead(lockC.pid, 10_000);
    expect(fs.existsSync(resolveWriterLockPath(homeC))).toBe(false);

    const exitAPromise = waitForChildExit(appA.process(), 15_000);
    await trayPageA.locator('button[data-action="quit"]').click();
    const exitA = await exitAPromise;
    expect(exitA.code).toBe(0);

    await waitForProcessDead(lockA.pid, 10_000);
    expect(fs.existsSync(resolveWriterLockPath(homeA))).toBe(false);
  });

  test('TSUBASA_NO_ERROR_DIALOG=1 exits non-zero promptly on startup failure without leaking server or writer.lock', async () => {
    const homeDir = allocTempDir('tsubasa-e2e-el-fail-home-');
    const userDataDir = allocTempDir('tsubasa-e2e-el-fail-ud-');
    const blockedDbDir = path.join(homeDir, 'blocked-db-dir');
    fs.mkdirSync(blockedDbDir, { recursive: true });
    const port = await allocateUnusedLoopbackPort();

    const child = trackChild(
      spawn(ELECTRON_BINARY, [DIST_ELECTRON_MAIN], {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'ignore', 'pipe'],
        env: buildIsolatedElectronEnv({
          TSUBASA_HOME: homeDir,
          TSUBASA_ELECTRON_USER_DATA: userDataDir,
          TSUBASA_NO_ERROR_DIALOG: '1',
          TSUBASA_DB_PATH: blockedDbDir,
          PORT: String(port),
        }),
      })
    );

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    const exitResult = await waitForChildExit(child, 15_000);
    expect(exitResult.code).toBe(1);
    expect(stderr).toContain('Fatal Electron startup error');
    expect(fs.existsSync(resolveWriterLockPath(homeDir))).toBe(false);

    let portReachable = false;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(500),
      });
      await res.body?.cancel().catch(() => {});
      portReachable = true;
    } catch {
      portReachable = false;
    }
    expect(portReachable).toBe(false);
  });
});
