import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, dialog, ipcMain, nativeTheme, shell, Tray, type WebContents } from 'electron';
import type { DesktopThemeChoice } from '../shared/desktop.js';
import { createDesktopSession } from './desktopSession.js';
import { attachDownloads } from './downloads.js';
import { attachNavigationPolicy } from './navigationPolicy.js';
import {
  isValidThemeChoice,
  mapThemeChoiceToNativeSource,
  readDesktopPrefs,
  resolveElectronHomeDir,
  resolveShellBackgroundColor,
  writeDesktopPrefs,
} from './paths.js';
import { startServerHost, type ServerHostHandle } from './serverHost.js';
import { createTrayIcon, readIcoPngFrames } from './trayIcon.js';
import { TrayMenuController } from './trayMenu.js';
import { createRimmedWindow, RIM_INSET_PX, type RimmedWindowHandle } from './windowRim.js';
import {
  AUTOSTART_ARG,
  checkIsElevatedOnWindows,
  getAutostartEnabled,
  isAutostartSupported,
  setAutostartEnabled,
} from './windowsPlatform.js';

const APP_NAME = 'Tsubasa~ Cloud';
const APP_USER_MODEL_ID = 'com.tsubasa.cloud';
const FALLBACK_REVEAL_MS = 2500;

const startedFromAutostart = process.argv.includes(AUTOSTART_ARG);

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(MODULE_DIR, '..', '..');
const PRELOAD_PATH = path.join(MODULE_DIR, 'preload.cjs');
const TRAY_PRELOAD_PATH = path.join(MODULE_DIR, 'trayPreload.cjs');
const APP_ICON_PATH = path.join(PACKAGE_ROOT, 'build', 'icon.ico');

app.setName(APP_NAME);
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}
const customUserDataDir = process.env.TSUBASA_ELECTRON_USER_DATA?.trim();
if (customUserDataDir) {
  app.setPath('userData', path.resolve(customUserDataDir));
}

let mainWindow: RimmedWindowHandle | null = null;
let desktopSession: Awaited<ReturnType<typeof createDesktopSession>> | null = null;
let disposeDesktopHeaders: (() => void) | undefined;
let uiVisible = false;
let visibilityGeneration = 0;
let lanEnabled = false;
let lanBusy = false;
let lanAvailable = false;
let disposeDownloads: (() => void) | undefined;
let tray: Tray | null = null;
let trayMenu: TrayMenuController | null = null;
let serverHost: ServerHostHandle | null = null;
let serverHostPromise: Promise<ServerHostHandle> | null = null;
let homeDir = '';
let currentThemeChoice: DesktopThemeChoice = 'auto';
let isQuitting = false;
let teardownComplete = false;
let teardownPromise: Promise<void> | null = null;
let exitCode = 0;
let isElevatedPromise: Promise<boolean> = Promise.resolve(false);

function isMainWindowSender(sender: WebContents): boolean {
  return Boolean(
    mainWindow && !mainWindow.webContents.isDestroyed() && sender === mainWindow.webContents
  );
}

function restoreMainWindow(): void {
  if (!mainWindow || mainWindow.win.isDestroyed()) {
    return;
  }
  const { win, webContents } = mainWindow;
  if (win.isMinimized()) {
    win.restore();
  }
  if (!win.isVisible()) {
    win.show();
  }
  win.focus();
  if (!webContents.isDestroyed()) {
    webContents.focus();
  }
}

function resolveIsDarkTheme(): boolean {
  if (currentThemeChoice === 'dark') return true;
  if (currentThemeChoice === 'light') return false;
  return nativeTheme.shouldUseDarkColors;
}

async function refreshLanStatus(): Promise<void> {
  try {
    const status = await desktopSession?.status();
    if (status) { lanEnabled = status.enabled; lanAvailable = status.lanAvailable; }
  } catch { lanAvailable = false; }
  trayMenu?.syncState();
}

async function toggleLan(): Promise<void> {
  if (lanBusy || !desktopSession) return;
  lanBusy = true;
  trayMenu?.syncState();
  try { await desktopSession.configure(!lanEnabled); }
  catch (err) { console.error('Cannot change mobile browser access:', err); }
  finally { lanBusy = false; await refreshLanStatus(); }
}

function updateUiVisibility(visible: boolean): void {
  if (!desktopSession) return;
  const generation = ++visibilityGeneration;
  uiVisible = false;
  if (!visible && mainWindow && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('tsubasa:ui-visible', false);
  }
  void desktopSession.setVisible(visible).then(() => {
    if (generation !== visibilityGeneration || !mainWindow || mainWindow.win.isDestroyed() || mainWindow.win.isVisible() !== visible) return;
    uiVisible = visible;
    mainWindow.webContents.send('tsubasa:ui-visible', visible);
  }).catch((err: unknown) => console.error('Cannot update desktop visibility:', err));
}

function createTray(icoFrames: Map<number, Buffer>): void {
  const icon = createTrayIcon(icoFrames, APP_ICON_PATH);
  tray = new Tray(icon);
  tray.setToolTip(APP_NAME);

  trayMenu = new TrayMenuController({
    appName: APP_NAME,
    preloadPath: TRAY_PRELOAD_PATH,
    getState: () => ({
      isDark: resolveIsDarkTheme(),
      autostartEnabled: getAutostartEnabled(),
      autostartAvailable: isAutostartSupported(),
      lanEnabled, lanBusy, lanAvailable,
    }),
    beforeOpen: refreshLanStatus,
    onToggleLan: () => { void toggleLan(); },
    onShow: () => restoreMainWindow(),
    onToggleAutostart: () => {
      if (!isAutostartSupported()) return;
      setAutostartEnabled(!getAutostartEnabled(), APP_USER_MODEL_ID);
    },
    onQuit: () => {
      isQuitting = true;
      app.quit();
    },
  });

  tray.on('click', () => {
    trayMenu?.hide();
    restoreMainWindow();
  });

  tray.on('right-click', () => {
    if (tray) {
      void trayMenu?.toggle(tray);
    }
  });
}

function registerIpcHandlers(): void {
  ipcMain.on('tsubasa:set-title', (event, rawTitle: unknown) => {
    if (!isMainWindowSender(event.sender)) return;
    if (typeof rawTitle !== 'string') return;
    const trimmed = rawTitle.trim();
    if (!trimmed || !mainWindow || mainWindow.win.isDestroyed()) return;
    mainWindow.win.setTitle(trimmed);
  });

  ipcMain.on('tsubasa:get-ui-visible', (event) => {
    event.returnValue = isMainWindowSender(event.sender) && uiVisible;
  });

  ipcMain.on('tsubasa:get-theme-choice', (event) => {
    event.returnValue = isMainWindowSender(event.sender) ? currentThemeChoice : 'auto';
  });

  ipcMain.on('tsubasa:set-theme-choice', (event, rawChoice: unknown) => {
    if (!isMainWindowSender(event.sender)) return;
    if (!isValidThemeChoice(rawChoice)) return;
    currentThemeChoice = rawChoice;
    nativeTheme.themeSource = mapThemeChoiceToNativeSource(rawChoice);
    writeDesktopPrefs(homeDir, { themeChoice: rawChoice });
    mainWindow?.refresh();
    trayMenu?.syncState();
  });

  ipcMain.handle('tsubasa:is-elevated', (event) => {
    if (!isMainWindowSender(event.sender)) {
      return false;
    }
    return isElevatedPromise;
  });

  nativeTheme.on('updated', () => {
    if (currentThemeChoice !== 'auto') return;
    mainWindow?.refresh();
    trayMenu?.syncState();
  });
}

function createMainWindow(host: ServerHostHandle): RimmedWindowHandle {
  const useEmbeddedExeIcon = process.platform === 'win32' && app.isPackaged;

  const rim = createRimmedWindow({
    windowOptions: {
      width: 1280 + RIM_INSET_PX * 2,
      height: 720 + RIM_INSET_PX * 2,
      minWidth: 640 + RIM_INSET_PX * 2,
      minHeight: 480 + RIM_INSET_PX * 2,
      useContentSize: true,
      show: false,
      title: APP_NAME,
      ...(useEmbeddedExeIcon ? {} : { icon: APP_ICON_PATH }),
      autoHideMenuBar: true,
    },
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
    isDark: resolveIsDarkTheme,
    resolveContentBg: () =>
      resolveShellBackgroundColor(currentThemeChoice, nativeTheme.shouldUseDarkColors),
  });

  const { win, webContents } = rim;

  win.removeMenu();

  let revealed = false;
  let fallbackRevealTimer: ReturnType<typeof setTimeout> | null = null;
  if (!startedFromAutostart) {
    const showOnce = () => {
      if (revealed || win.isDestroyed()) return;
      revealed = true;
      if (fallbackRevealTimer) {
        clearTimeout(fallbackRevealTimer);
        fallbackRevealTimer = null;
      }
      win.show();
      if (!webContents.isDestroyed()) {
        webContents.focus();
      }
    };
    fallbackRevealTimer = setTimeout(showOnce, FALLBACK_REVEAL_MS);
    webContents.once('did-finish-load', showOnce);
  }

  disposeDesktopHeaders = desktopSession?.attach(webContents, host.rendererUrl);
  win.on('show', () => updateUiVisibility(true));
  win.on('hide', () => updateUiVisibility(false));

  attachNavigationPolicy(webContents, {
    rendererUrl: host.rendererUrl,
    serverUrl: host.serverUrl,
  });
  disposeDownloads = attachDownloads(webContents, host, isMainWindowSender, ipcMain, shell);

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    if (fallbackRevealTimer) {
      clearTimeout(fallbackRevealTimer);
      fallbackRevealTimer = null;
    }
    if (mainWindow === rim) {
      disposeDownloads?.();
      disposeDownloads = undefined;
      mainWindow = null;
    }
  });

  return rim;
}

function runTeardown(requestedExitCode = 0): Promise<void> {
  if (requestedExitCode !== 0) {
    exitCode = requestedExitCode;
  }
  if (!teardownPromise) {
    teardownPromise = (async () => {
      try {
        disposeDesktopHeaders?.();
        disposeDesktopHeaders = undefined;
        if (desktopSession) {
          await desktopSession.close().catch((err: unknown) => console.error('Cannot release desktop session:', err));
          desktopSession = null;
        }
        disposeDownloads?.();
        disposeDownloads = undefined;
        if (trayMenu) {
          trayMenu.destroy();
          trayMenu = null;
        }
        if (tray && !tray.isDestroyed()) {
          tray.destroy();
        }
        tray = null;
        if (serverHost) {
          const host = serverHost;
          serverHost = null;
          await host.close();
        } else if (serverHostPromise) {
          const pendingHost = serverHostPromise;
          serverHostPromise = null;
          await pendingHost.then(
            (host) => {
              if (serverHost === host) {
                serverHost = null;
              }
              return host.close();
            },
            () => {}
          );
        }
      } catch (err) {
        console.error('Error during Electron shutdown:', err);
      } finally {
        teardownComplete = true;
        if (exitCode !== 0) {
          if (mainWindow && !mainWindow.win.isDestroyed()) {
            mainWindow.win.destroy();
            mainWindow = null;
          }
          app.exit(exitCode);
        } else {
          app.quit();
        }
      }
    })();
  }
  return teardownPromise;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    restoreMainWindow();
  });

  app.on('window-all-closed', () => {
    if (isQuitting) {
      app.quit();
    }
  });

  app.on('before-quit', (event) => {
    isQuitting = true;
    if (teardownComplete) {
      return;
    }
    event.preventDefault();
    void runTeardown();
  });

  void app
    .whenReady()
    .then(async () => {
      if (isQuitting) return;

      homeDir = resolveElectronHomeDir({
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        userDataPath: app.getPath('userData'),
        packageRoot: PACKAGE_ROOT,
      });
      process.env.TSUBASA_HOME = homeDir;

      const prefs = readDesktopPrefs(homeDir);
      currentThemeChoice = prefs.themeChoice;
      nativeTheme.themeSource = mapThemeChoiceToNativeSource(currentThemeChoice);

      registerIpcHandlers();
      isElevatedPromise = checkIsElevatedOnWindows();

      const pendingHost = startServerHost({
        isPackaged: app.isPackaged,
        homeDir,
        packageRoot: PACKAGE_ROOT,
        onAuthCompleted: (payload) => {
          if (mainWindow && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('tsubasa:auth-completed', payload);
          }
        },
        onUnexpectedExit: (event) => {
          if (isQuitting) {
            return;
          }
          serverHost = null;
          exitCode = 1;
          isQuitting = true;
          const detail = event.error
            ? event.error.message
            : `code=${String(event.code)}, signal=${String(event.signal)}`;
          if (process.env.TSUBASA_NO_ERROR_DIALOG !== '1') {
            dialog.showErrorBox(
              APP_NAME,
              `Tsubasa~ Cloud server exited unexpectedly (${detail}).`
            );
          }
          void runTeardown(1);
        },
      });
      serverHostPromise = pendingHost;
      const startedHost = await pendingHost.finally(() => {
        if (serverHostPromise === pendingHost) {
          serverHostPromise = null;
        }
      });
      if (isQuitting) {
        if (!teardownPromise) {
          serverHost = startedHost;
          await runTeardown();
        }
        return;
      }
      serverHost = startedHost;

      desktopSession = await createDesktopSession(serverHost.serverUrl);
      await refreshLanStatus();
      const icoFrames = readIcoPngFrames(APP_ICON_PATH);
      createTray(icoFrames);
      mainWindow = createMainWindow(serverHost);
      void mainWindow.webContents.loadURL(serverHost.rendererUrl).catch((err: unknown) => {
        if (!isQuitting) {
          console.error('Failed to load renderer URL:', err);
        }
      });
    })
    .catch((err) => {
      if (isQuitting) {
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      console.error('Fatal Electron startup error:', err);
      isQuitting = true;
      exitCode = 1;
      if (process.env.TSUBASA_NO_ERROR_DIALOG !== '1') {
        dialog.showErrorBox(APP_NAME, `Failed to start Tsubasa~ Cloud:\n\n${message}`);
      }
      void runTeardown(1);
    });
}
