import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import yauzl from 'yauzl';
import {
  _electron,
  chromium,
  expect,
  test,
  type Browser,
  type ElectronApplication,
  type Locator,
  type Page,
} from '@playwright/test';
import { requestDesktopApi } from '../../src/electron/desktopSession.js';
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
  DesktopDownloadItem,
  TrayMenuAction,
  TrayMenuState,
} from '../../src/shared/desktop.js';
import { isLanControlUrl, type LanWindowResult } from '../../src/shared/lanAccess.js';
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
    __downloadEvents?: DesktopDownloadItem[];
    __unsubscribeDownloads?: () => void;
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
      const mainPage = pages.find(
        (page) => page.url().startsWith(expectedServerOrigin) && !isLanControlUrl(page.url())
      );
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

async function waitForLanPage(
  electronApp: ElectronApplication,
  expectedServerOrigin: string,
  timeoutMs = 20_000
): Promise<Page> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lanPage = electronApp
      .windows()
      .find((page) => page.url().startsWith(expectedServerOrigin) && isLanControlUrl(page.url()));
    if (lanPage) {
      return lanPage;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  const urls = electronApp.windows().map((page) => page.url());
  throw new Error(
    `Timed out waiting for Electron LAN target (${expectedServerOrigin}/lan). Found: ${JSON.stringify(urls)}`
  );
}

async function waitForLanPageClosed(
  electronApp: ElectronApplication,
  expectedServerOrigin: string,
  timeoutMs = 10_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lanPage = electronApp
      .windows()
      .find((page) => page.url().startsWith(expectedServerOrigin) && isLanControlUrl(page.url()));
    if (!lanPage) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for Electron LAN target (${expectedServerOrigin}/lan) to close`);
}

function showTrayMenu(electronApp: ElectronApplication) {
  return electronApp.evaluate(({ BrowserWindow }) => {
    const menu = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith('data:text/html'));
    if (!menu) throw new Error('Tray menu missing');
    menu.show();
    menu.focus();
    const { width, height } = menu.getBounds();
    return { width, height };
  });
}

function readRimmedWindowState(
  electronApp: ElectronApplication,
  targetKind: 'main' | 'lan'
): Promise<{
  id: number;
  title: string;
  visible: boolean;
  minimized: boolean;
  focused: boolean;
  alwaysOnTop: boolean;
} | null> {
  return electronApp.evaluate(({ BaseWindow, BrowserWindow, WebContentsView }, kind) => {
    for (const win of BaseWindow.getAllWindows()) {
      if (win instanceof BrowserWindow) continue;
      const contentView = win.contentView.children.find(
        (child): child is Electron.WebContentsView => child instanceof WebContentsView
      );
      const rawUrl = contentView?.webContents.getURL() ?? '';
      let isLan = false;
      try {
        const pathname = new URL(rawUrl).pathname;
        isLan = pathname === '/lan' || pathname === '/lan/';
      } catch {
        isLan = false;
      }
      if ((kind === 'lan') === isLan) {
        return {
          id: win.id,
          title: win.getTitle(),
          visible: win.isVisible(),
          minimized: win.isMinimized(),
          focused: win.isFocused(),
          alwaysOnTop: win.isAlwaysOnTop(),
        };
      }
    }
    return null;
  }, targetKind);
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
    const mainPage = pages.find(
      (page) => page.url().startsWith(expectedServerOrigin) && !isLanControlUrl(page.url())
    );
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

  async function launchWithOAuth(
    autostart = false,
    options: { extraArgs?: string[]; homeDir?: string; userDataDir?: string } = {}
  ) {
    if (!fakeDrive) {
      throw new Error('Fake Drive server not initialized');
    }

    const homeDir = options.homeDir ?? allocTempDir('tsubasa-e2e-el-home-');
    const userDataDir = options.userDataDir ?? allocTempDir('tsubasa-e2e-el-ud-');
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
        args: [
          DIST_ELECTRON_MAIN,
          ...(autostart ? ['--autostart'] : []),
          ...(options.extraArgs ?? []),
        ],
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

    return { electronApp, homeDir, userDataDir, port, serverUrl, seededOAuth };
  }

  test('starts hidden without a lease, opens LAN window from tray, keeps LAN on after close, and reclaims on tray show', async () => {
    const { electronApp, serverUrl, homeDir } = await launchWithOAuth(true);
    try {
      const { mainPage, trayPage } = await waitForElectronPages(electronApp, serverUrl);
      await expect.poll(() => mainPage.evaluate(() => window.tsubasaDesktop?.getUiVisible())).toBe(false);
      const state = await fetch(`${serverUrl}/api/debug/state`);
      expect(state.ok).toBe(true);
      expect(((await state.json()) as DebugStateResponse).serverCore.activeInstanceLease).toBeNull();
      const geometry = await showTrayMenu(electronApp);
      expect(geometry).toEqual({ width: 224, height: 99 });

      const lanItem = trayPage.locator('[data-action="open-lan"]');
      await expect(lanItem).toHaveAttribute('role', 'menuitem');
      await expect(lanItem).toHaveAttribute('data-active', 'false');
      await expect(lanItem).toHaveAttribute('aria-label', 'Mobile browser access');
      await lanItem.click();

      const lanPage = await waitForLanPage(electronApp, serverUrl);
      await expect(lanPage.getByRole('button', { name: 'Turn on' })).toBeVisible();
      await lanPage.getByRole('button', { name: 'Turn on' }).click();
      await expect.poll(async () => {
        const response = await fetch(`${serverUrl}/api/lan/status`);
        return ((await response.json()) as { enabled: boolean }).enabled;
      }).toBe(true);
      expect(fs.existsSync(path.join(homeDir, 'data', 'lan-access.json'))).toBe(false);
      expect(await mainPage.evaluate(() => window.tsubasaDesktop?.getUiVisible())).toBe(false);
      expect(((await (await fetch(`${serverUrl}/api/debug/state`)).json()) as DebugStateResponse).serverCore.activeInstanceLease).toBeNull();

      await showTrayMenu(electronApp);
      await expect(lanItem).toHaveAttribute('data-active', 'true');
      await expect(lanItem).toHaveAttribute('aria-label', 'Mobile browser access, active');

      await lanPage.getByRole('button', { name: 'Close', exact: true }).click();
      await waitForLanPageClosed(electronApp, serverUrl);
      const afterCloseStatus = (await (await fetch(`${serverUrl}/api/lan/status`)).json()) as { enabled: boolean };
      expect(afterCloseStatus.enabled).toBe(true);
      expect(((await (await fetch(`${serverUrl}/api/debug/state`)).json()) as DebugStateResponse).serverCore.activeInstanceLease).toBeNull();

      await trayPage.locator('[data-action="show"]').click();
      await waitForWorkspaceIdle(mainPage);
      await expect.poll(() => mainPage.evaluate(() => window.tsubasaDesktop?.getUiVisible())).toBe(true);
    } finally {
      await electronApp.close();
    }
  });

  test('supports --lan cold launch, second-instance --lan without waking hidden main, open-window control channel, and per-session reset', async () => {
    const { electronApp, homeDir, userDataDir, serverUrl } = await launchWithOAuth(false, {
      extraArgs: ['--lan'],
    });
    const electronProc = electronApp.process();
    try {
      const lock = await waitForWriterLock(homeDir);
      trackedServerPids.add(lock.pid);
      const { mainPage, trayPage } = await waitForElectronPages(electronApp, serverUrl);
      const lanPage = await waitForLanPage(electronApp, serverUrl);

      const readLanEnabled = async () =>
        (await requestDesktopApi<{ enabled: boolean }>(serverUrl, '/api/lan/status')).enabled;
      const readLease = async () =>
        (await requestDesktopApi<DebugStateResponse>(serverUrl, '/api/debug/state')).serverCore.activeInstanceLease;
      const expectLanFocused = (id?: number) =>
        expect.poll(() => readRimmedWindowState(electronApp, 'lan')).toMatchObject({
          ...(id === undefined ? {} : { id }),
          visible: true,
          focused: true,
          minimized: false,
          alwaysOnTop: false,
        });
      const expectMainHidden = async () => {
        expect((await readRimmedWindowState(electronApp, 'main'))?.visible).toBe(false);
        expect(await mainPage.evaluate(() => window.tsubasaDesktop?.getUiVisible())).toBe(false);
        expect(await readLease()).toBeNull();
      };
      await expect.poll(readLanEnabled).toBe(true);
      expect(fs.existsSync(path.join(homeDir, 'data', 'lan-access.json'))).toBe(false);

      await expectLanFocused();

      const lanItem = trayPage.locator('[data-action="open-lan"]');
      await expect(lanItem).toHaveAttribute('data-active', 'true');
      await expect(lanItem).toHaveAttribute('aria-label', 'Mobile browser access, active');

      await mainPage.evaluate(() => {
        window.tsubasaDesktop?.setThemeChoice('dark');
      });
      await expect
        .poll(() => lanPage.evaluate(() => window.tsubasaDesktop?.getThemeChoice()))
        .toBe('dark');

      const main = await readRimmedWindowState(electronApp, 'main');
      const lan = await readRimmedWindowState(electronApp, 'lan');
      if (!main || !lan) throw new Error('Expected main and LAN windows');
      await electronApp.evaluate(({ BaseWindow }, id) => BaseWindow.fromId(id)?.hide(), main.id);
      await expect.poll(async () => (await readRimmedWindowState(electronApp, 'main'))?.visible).toBe(false);
      await expect.poll(readLease).toBeNull();
      await lanPage.getByRole('button', { name: 'Turn off' }).click();
      await expect.poll(readLanEnabled).toBe(false);
      await electronApp.evaluate(({ BaseWindow }, id) => BaseWindow.fromId(id)?.minimize(), lan.id);
      await showTrayMenu(electronApp);
      await expect.poll(() => readRimmedWindowState(electronApp, 'lan')).toMatchObject({
        id: lan.id, minimized: true, focused: false,
      });

      const launchSecondLan = async () => {
        const child = trackChild(
          spawn(ELECTRON_BINARY, [DIST_ELECTRON_MAIN, '--lan'], {
            cwd: REPO_ROOT,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: buildIsolatedElectronEnv({
              TSUBASA_HOME: homeDir,
              TSUBASA_ELECTRON_USER_DATA: userDataDir,
              TSUBASA_NO_ERROR_DIALOG: '1',
              TSUBASA_DRIVE_ENDPOINT: fakeDrive!.url,
              TSUBASA_DRIVE_RETRY_SCALE: '0.01',
            }),
          })
        );
        expect((await waitForChildExit(child, 10_000)).code).toBe(0);
      };
      const closeLan = async (page: Page) => {
        await page.evaluate(() => window.tsubasaDesktop?.closeWindow?.());
        await waitForLanPageClosed(electronApp, serverUrl);
        expect(await readLanEnabled()).toBe(true);
      };

      await launchSecondLan();
      await expect.poll(readLanEnabled).toBe(true);
      await expectLanFocused(lan.id);
      expect(await waitForLanPage(electronApp, serverUrl)).toBe(lanPage);
      await expect(lanPage.getByRole('button', { name: 'Turn off' })).toBeVisible();
      await expectMainHidden();

      await closeLan(lanPage);
      await launchSecondLan();
      const reopenedLanPage = await waitForLanPage(electronApp, serverUrl);
      await expectLanFocused();
      await expectMainHidden();
      await closeLan(reopenedLanPage);

      const openResult = await requestDesktopApi<LanWindowResult>(
        serverUrl,
        '/api/lan/open-window',
        'POST'
      );
      expect(openResult).toEqual({ opened: true });

      await waitForLanPage(electronApp, serverUrl);
      await expectLanFocused();
      await expectMainHidden();

      const exitPromise = waitForChildExit(electronProc, 15_000);
      await trayPage.locator('button[data-action="quit"]').click();
      expect((await exitPromise).code).toBe(0);
      await waitForProcessDead(lock.pid, 10_000);
      expect(fs.existsSync(resolveWriterLockPath(homeDir))).toBe(false);
    } finally {
      if (electronProc.exitCode === null && electronProc.signalCode === null) {
        await electronApp.close();
      }
    }

    const restarted = await launchWithOAuth(false, { homeDir });
    try {
      const restartedLock = await waitForWriterLock(homeDir);
      trackedServerPids.add(restartedLock.pid);
      await waitForElectronPages(restarted.electronApp, restarted.serverUrl);
      const statusRes = await fetch(`${restarted.serverUrl}/api/lan/status`);
      expect(statusRes.status).toBe(200);
      expect(((await statusRes.json()) as { enabled: boolean }).enabled).toBe(false);
      expect(
        restarted.electronApp
          .windows()
          .some((page) => isLanControlUrl(page.url()))
      ).toBe(false);
    } finally {
      await restarted.electronApp.close();
    }
  });

  test('runs sandboxed preload, IPC roundtrips, lease preemption, tray actions, and clean before-quit teardown', async () => {
    const { electronApp, homeDir, userDataDir, port, serverUrl, seededOAuth } = await launchWithOAuth();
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
        hasOnThemeChoiceChanged: typeof window.tsubasaDesktop?.onThemeChoiceChanged === 'function',
        hasOnLanStatusChanged: typeof window.tsubasaDesktop?.onLanStatusChanged === 'function',
        hasCloseWindow: typeof window.tsubasaDesktop?.closeWindow === 'function',
        hasIsElevated: typeof window.tsubasaDesktop?.isElevated === 'function',
        hasOnAuthCompleted: typeof window.tsubasaDesktop?.onAuthCompleted === 'function',
        hasDownloads: [
          'startDownload', 'pauseDownload', 'resumeDownload', 'cancelDownload',
          'dismissDownload', 'revealDownload', 'onDownloadUpdated',
        ]
          .every((key) => typeof Reflect.get(window.tsubasaDesktop!, key) === 'function'),
        hasNodeRequire: typeof (globalThis as Record<string, unknown>).require !== 'undefined',
      }));
      expect(bridgeInfo).toEqual({
        isElectron: true,
        hasSetTitle: true,
        hasGetTheme: true,
        hasSetTheme: true,
        hasOnThemeChoiceChanged: true,
        hasOnLanStatusChanged: true,
        hasCloseWindow: true,
        hasIsElevated: true,
        hasOnAuthCompleted: true,
        hasDownloads: true,
        hasNodeRequire: false,
      });

      const readMainBaseWindowState = () => readRimmedWindowState(electronApp, 'main');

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
        `${serverUrl}/api/auth/callback?code=electron-smoke-oauth-code&state=${await oauthState(serverUrl, 'electron-oauth-acc')}`,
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

      const releaseStatus = await mainPage.evaluate(async (instanceId) => {
        const response = await fetch('/api/instance/release', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ instanceId }),
        });
        return response.status;
      }, initialElectronInstanceId);
      expect(releaseStatus).toBe(200);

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

      const hiddenResult = await electronApp.evaluate(({ BaseWindow, BrowserWindow, WebContentsView }) => {
        for (const win of BaseWindow.getAllWindows()) {
          if (win instanceof BrowserWindow) continue;
          const view = win.contentView.children.find(
            (child): child is Electron.WebContentsView => child instanceof WebContentsView
          );
          const rawUrl = view?.webContents.getURL() ?? '';
          const pathname = rawUrl ? new URL(rawUrl).pathname : '';
          if (pathname !== '/lan' && pathname !== '/lan/') {
            win.hide();
            return win.isVisible();
          }
        }
        throw new Error('Main BaseWindow not found');
      });
      expect(hiddenResult).toBe(false);
      await expect.poll(async () => (await fetchDebugState()).serverCore.activeInstanceLease).toBeNull();
      await expect.poll(() => mainPage.evaluate(() => window.tsubasaDesktop?.getUiVisible())).toBe(false);
      const lanButton = trayPage.locator('[data-action="open-lan"]');
      await expect(lanButton).toContainText('Mobile browser access');

      await trayPage.locator('button[data-action="show"]').click();
      await expect
        .poll(async () => (await readMainBaseWindowState())?.visible)
        .toBe(true);

      await expect.poll(async () => (await fetchDebugState()).serverCore.activeInstanceLease?.ownerKind).toBe('electron');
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

  async function prepareDownloads() {
    const { electronApp, serverUrl, homeDir } = await launchWithOAuth();
    trackedServerPids.add((await waitForWriterLock(homeDir)).pid);
    const { mainPage } = await waitForElectronPages(electronApp, serverUrl);
    await waitForWorkspaceIdle(mainPage);
    const directory = allocTempDir('tsubasa-e2e-el-downloads-');
    await electronApp.evaluate(({ session }, destination) => {
      session.defaultSession.on('will-download', (event, item) => {
        if (event.defaultPrevented) return;
        const id = new URL(item.getURL()).searchParams.get('desktopDownloadId');
        if (!id || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('Missing download attempt ID');
        item.setSavePath(`${destination}/${id}`);
      });
    }, directory);
    const auth = await fetch(
      `${serverUrl}/api/auth/callback?code=electron-smoke-oauth-code&state=${await oauthState(serverUrl, 'electron-oauth-acc')}`,
      { redirect: 'manual' }
    );
    expect(auth.status).toBe(302);
    await auth.body?.cancel();
    async function upload(filename: string) {
      const content = Buffer.from(`Electron download fixture for ${filename}`);
      const query = new URLSearchParams({ virtualPath: '/' + filename, sizeBytes: String(content.length) });
      const res = await fetch(`${serverUrl}/api/files/upload?${query}`, { method: 'POST', body: content });
      expect(res.status).toBe(200);
      const record = await res.json() as { id: string; driveFileId: string };
      return { ...record, content, filename };
    }
    return { mainPage, directory, upload };
  }

  test('download IPC correlates duplicate file requests and rejects an unavailable ticket', async () => {
    const { mainPage, directory, upload } = await prepareDownloads();
    const file = await upload('sample.txt');
    const ids = await mainPage.evaluate(async (fileId) => {
      const bridge = window.tsubasaDesktop!;
      window.__downloadEvents = [];
      window.__unsubscribeDownloads = bridge.onDownloadUpdated((item) => window.__downloadEvents!.push(item));
      const [first, second, expired] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      const request = { kind: 'file' as const, fileId, poolId: 1, filename: 'sample.txt', id: first };
      const accepted = await Promise.all([
        bridge.startDownload(request),
        bridge.startDownload({ ...request, id: second }),
        bridge.startDownload({ kind: 'archive', ticket: 'x'.repeat(32), id: expired, filename: 'missing.zip' }),
        bridge.startDownload(request),
        bridge.startDownload({ ...request, id: crypto.randomUUID(), fileId: '../other' }),
      ]);
      return { first, second, expired, accepted };
    }, file.id);
    expect(ids.accepted).toEqual([true, true, true, false, false]);
    const events = () => mainPage.evaluate(() => window.__downloadEvents!);
    await expect.poll(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ids.first, state: 'completed' }),
      expect.objectContaining({ id: ids.second, state: 'completed' }),
    ]));
    await expect.poll(async () => (await events()).find((item) => item.id === ids.expired)?.state).toBe('failed');
    const updates = await events();
    for (const id of [ids.first, ids.second]) {
      expect(updates.some((item) => item.id === id && item.state === 'progressing')).toBe(true);
      expect(updates.find((item) => item.id === id && item.state === 'completed')?.receivedBytes).toBe(file.content.length);
      expect(fs.readFileSync(path.join(directory, id))).toEqual(file.content);
    }
    for (const update of updates) expect(update).not.toHaveProperty('savePath');
    expect(await mainPage.evaluate(async ({ first, second, expired }) => {
      const bridge = window.tsubasaDesktop!;
      window.__unsubscribeDownloads!();
      return [
        await bridge.revealDownload(expired),
        await bridge.cancelDownload(first),
        await bridge.dismissDownload(first),
        await bridge.dismissDownload(second),
        await bridge.dismissDownload(expired),
        await bridge.revealDownload(first),
        await bridge.dismissDownload(first),
      ];
    }, ids)).toEqual([false, false, true, true, true, false, false]);
  });

  test('download activity clears finished files, cancels a paused ZIP and resumes a fresh retry', async () => {
    if (!fakeDrive) throw new Error('Fake Drive server not initialized');
    const { mainPage, directory, upload } = await prepareDownloads();
    const a = await upload('first.txt');
    const b = await upload('second.txt');
    await mainPage.reload();
    await waitForWorkspaceIdle(mainPage);
    const bar = mainPage.locator('[data-transfer-activity-bar="true"]');
    const pill = bar.locator('[data-transfer-pill="download"]');
    const clear = bar.locator('[data-transfer-action="clear-finished-downloads"]');
    await expect(bar).toHaveCount(0);
    await mainPage.getByRole('row').filter({ hasText: a.filename }).getByRole('button', { name: 'Download file' }).click();
    await expect(pill.getByRole('button', { name: 'Show first.txt in folder' })).toBeVisible();
    expect(fs.readFileSync(path.join(directory, (await pill.getAttribute('data-transfer-id'))!))).toEqual(a.content);
    await expect(clear).toHaveCount(0);
    await mainPage.getByRole('row').filter({ hasText: b.filename }).getByRole('button', { name: 'Download file' }).click();
    await expect(bar.getByRole('button', { name: 'Show second.txt in folder' })).toBeVisible();
    await expect(clear).toHaveAccessibleName('Clear finished downloads');
    for (const file of [a, b]) {
      await mainPage.getByRole('checkbox', { name: `Select file ${file.filename}` }).click();
    }
    const ticket = () => mainPage.waitForResponse(
      (res) => res.url().endsWith('/api/items/download') && res.request().method() === 'POST' && res.ok()
    ).then((res) => res.json() as Promise<{ ticket: string; filename: string }>);
    const expectWithinDesktopCap = async (locator: Locator) => {
      const box = await locator.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThan(0);
      expect(box!.width).toBeLessThanOrEqual(380.5);
      return box!.width;
    };

    const blockEntry = { method: 'GET', pathPrefix: `/drive/v3/files/${b.driveFileId}`, once: true };
    const barrier = fakeDrive.addBarrier(blockEntry);
    let initial;
    let firstPillWidth;
    try {
      const firstTicket = ticket();
      await mainPage.getByRole('button', { name: 'Download selected items' }).click();
      initial = await firstTicket;
      await fakeDrive.waitForBarrierHit(barrier, 10_000);
      await expect(pill).toHaveCount(3);
      const activePill = pill.nth(2);
      await activePill.scrollIntoViewIfNeeded();
      firstPillWidth = await expectWithinDesktopCap(pill.nth(0));
      await expectWithinDesktopCap(pill.nth(1));
      const activeZipWidth = await expectWithinDesktopCap(activePill);
      expect(firstPillWidth).toBeLessThan(activeZipWidth);

      await activePill.getByRole('button', { name: `Pause download ${initial.filename}` }).click();
      await expect(activePill.getByRole('button', { name: `Resume download ${initial.filename}` })).toBeVisible();
      await expectWithinDesktopCap(pill.nth(0));
      await expectWithinDesktopCap(pill.nth(1));
      await expectWithinDesktopCap(activePill);

      await clear.click();
      await expect(clear).toHaveCount(0);
      await expect(pill).toHaveCount(1);
      await expect(pill).toContainText('Paused');
      await expectWithinDesktopCap(pill);
      await pill.getByRole('button', { name: `Cancel download ${initial.filename}` }).click();
      await expect(pill.getByRole('button', { name: `Retry download ${initial.filename}` })).toBeVisible();
      await expectWithinDesktopCap(pill);
    } finally {
      fakeDrive.releaseBarrier(barrier);
    }
    const retryBarrier = fakeDrive.addBarrier(blockEntry);
    let retry;
    try {
      const retryTicket = ticket();
      await pill.getByRole('button', { name: `Retry download ${initial.filename}` }).click();
      retry = await retryTicket;
      expect(retry.ticket).not.toBe(initial.ticket);
      await fakeDrive.waitForBarrierHit(retryBarrier, 10_000);
      const retryPauseBtn = pill.getByRole('button', { name: `Pause download ${retry.filename}` });
      const retryResumeBtn = pill.getByRole('button', { name: `Resume download ${retry.filename}` });
      await expect(retryPauseBtn).toBeVisible();
      await expectWithinDesktopCap(pill);

      await retryPauseBtn.click();
      await expect(retryResumeBtn).toBeVisible();
      await expectWithinDesktopCap(pill);

      await retryResumeBtn.click();
      await expect(retryPauseBtn).toBeVisible();
      await expectWithinDesktopCap(pill);
    } finally {
      fakeDrive.releaseBarrier(retryBarrier);
    }
    await expect(pill.getByRole('button', { name: `Show ${retry.filename} in folder` })).toBeVisible();
    const completedZipWidth = await expectWithinDesktopCap(pill);
    expect(firstPillWidth).toBeLessThan(completedZipWidth);
    const archive = await yauzl.openPromise(path.join(directory, (await pill.getAttribute('data-transfer-id'))!));
    const entries = new Map<string, Buffer>();
    try {
      for await (const entry of archive.eachEntry()) {
        entries.set(entry.fileName, await buffer(await archive.openReadStreamPromise(entry)));
      }
    } finally {
      archive.close();
    }
    expect(entries).toEqual(new Map([[a.filename, a.content], [b.filename, b.content]]));
    await pill.getByRole('button', { name: `Dismiss download ${retry.filename}` }).click();
    await expect(bar).toHaveCount(0);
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

async function oauthState(serverUrl: string, accountId: string): Promise<string> {
  const res = await fetch(`${serverUrl}/api/accounts/auth-url/${encodeURIComponent(accountId)}`);
  if (!res.ok) throw new Error(`Cannot issue OAuth URL: ${res.status}`);
  const data = await res.json() as { url: string };
  const state = new URL(data.url).searchParams.get('state');
  if (!state) throw new Error('Missing OAuth state');
  return state;
}
