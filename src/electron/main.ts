import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, dialog, ipcMain, nativeTheme, shell, Tray, type WebContents } from 'electron';
import type { DesktopThemeChoice } from '../shared/desktop.js';
import { buildLanControlUrl } from '../shared/lanAccess.js';
import { createDesktopSessionLifecycle, retryDesktopOperation } from './desktopSession.js';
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
  hasLanArg,
  isAutostartSupported,
  setAutostartEnabled,
} from './windowsPlatform.js';

const APP_NAME = 'Tsubasa~ Cloud';
const LAN_WINDOW_TITLE = 'Mobile browser access · Tsubasa~ Cloud';
const LAN_TOOLTIP_ACTIVE = 'Tsubasa~ Cloud · Mobile browser access on';
const APP_USER_MODEL_ID = 'com.tsubasa.cloud';
const FALLBACK_REVEAL_MS = 2500;

const startedFromAutostart = process.argv.includes(AUTOSTART_ARG);
const startedWithLan = hasLanArg(process.argv);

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
let lanWindow: RimmedWindowHandle | null = null;
let desktopSessions: ReturnType<typeof createDesktopSessionLifecycle> | null = null;
let disposeDesktopHeaders: (() => void) | undefined;
let uiVisible = false;
let visibilityRequest = new AbortController();
let lanEnabled = false;
let startupReady = false;
let pendingRestoreMain = false;
let pendingActivateLan = startedWithLan;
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

function isLanWindowSender(sender: WebContents): boolean {
  return Boolean(
    lanWindow && !lanWindow.webContents.isDestroyed() && sender === lanWindow.webContents
  );
}

function hasPendingOrOpenLanWindow(): boolean {
  return (
    pendingActivateLan ||
    desktopSessions?.activatingLan ||
    Boolean(lanWindow && !lanWindow.win.isDestroyed())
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

function focusLanWindow(): void {
  if (!lanWindow || lanWindow.win.isDestroyed()) {
    return;
  }
  const { win, webContents } = lanWindow;
  if (win.isMinimized()) {
    win.restore();
  }
  if (!win.isVisible()) {
    win.show();
  }
  win.setAlwaysOnTop(true);
  win.moveTop();
  win.focus();
  win.setAlwaysOnTop(false);
  if (!webContents.isDestroyed()) {
    webContents.focus();
  }
}

function resolveIsDarkTheme(): boolean {
  if (currentThemeChoice === 'dark') return true;
  if (currentThemeChoice === 'light') return false;
  return nativeTheme.shouldUseDarkColors;
}

function syncLanState(nextEnabled?: boolean): void {
  if (typeof nextEnabled === 'boolean') {
    lanEnabled = nextEnabled;
  }
  tray?.setToolTip(lanEnabled ? LAN_TOOLTIP_ACTIVE : APP_NAME);
  trayMenu?.syncState();
}

function notifyLanWindowStatus(): void {
  if (lanWindow && !lanWindow.webContents.isDestroyed()) {
    lanWindow.webContents.send('tsubasa:lan-status');
  }
}

async function refreshLanStatus(session = desktopSessions?.current): Promise<void> {
  if (!session || isQuitting) return;
  try {
    const status = await session.status();
    if (!isQuitting) syncLanState(status.enabled);
  } catch {
  }
}

function openLanWindow(): void {
  if (isQuitting || !serverHost) {
    return;
  }
  if (lanWindow && !lanWindow.win.isDestroyed()) {
    focusLanWindow();
    notifyLanWindowStatus();
    void refreshLanStatus();
    return;
  }

  const useEmbeddedExeIcon = process.platform === 'win32' && app.isPackaged;
  const rim = createRimmedWindow({
    windowOptions: {
      width: 600 + RIM_INSET_PX * 2,
      height: 640 + RIM_INSET_PX * 2,
      minWidth: 520 + RIM_INSET_PX * 2,
      minHeight: 520 + RIM_INSET_PX * 2,
      useContentSize: true,
      show: false,
      alwaysOnTop: false,
      title: LAN_WINDOW_TITLE,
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

  lanWindow = rim;
  const { win, webContents } = rim;
  win.removeMenu();

  attachNavigationPolicy(webContents, {
    rendererUrl: serverHost.rendererUrl,
    serverUrl: serverHost.serverUrl,
  });

  let revealed = false;
  let fallbackRevealTimer: ReturnType<typeof setTimeout> | null = null;
  const showOnce = () => {
    if (revealed || win.isDestroyed()) return;
    revealed = true;
    if (fallbackRevealTimer) {
      clearTimeout(fallbackRevealTimer);
      fallbackRevealTimer = null;
    }
    focusLanWindow();
  };
  fallbackRevealTimer = setTimeout(showOnce, FALLBACK_REVEAL_MS);
  webContents.once('did-finish-load', showOnce);

  win.on('closed', () => {
    if (fallbackRevealTimer) {
      clearTimeout(fallbackRevealTimer);
      fallbackRevealTimer = null;
    }
    if (lanWindow === rim) {
      lanWindow = null;
      void refreshLanStatus();
    }
  });

  const lanUrl = buildLanControlUrl(serverHost.rendererUrl);
  void webContents.loadURL(lanUrl).catch((err: unknown) => {
    if (!isQuitting) {
      console.error('Failed to load LAN control URL:', err);
    }
  });
  void refreshLanStatus();
}

function activateLanFromCli(): void {
  if (isQuitting || !serverHost || !desktopSessions) return;
  if (!desktopSessions.current) void recoverDesktopSession();
  void desktopSessions.activateLan((status) => {
    if (isQuitting) return;
    if (status) syncLanState(status.enabled);
    openLanWindow();
  });
}

function publishUiVisibility(visible: boolean): void {
  uiVisible = visible;
  if (mainWindow && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send('tsubasa:ui-visible', visible);
  }
}

function isMainWindowVisible(): boolean {
  return Boolean(mainWindow && !mainWindow.win.isDestroyed() && mainWindow.win.isVisible());
}

function beginVisibilityUpdate(visible: boolean): AbortSignal {
  visibilityRequest.abort();
  visibilityRequest = new AbortController();
  if (visible) uiVisible = false;
  else publishUiVisibility(false);
  return visibilityRequest.signal;
}

async function offerDesktopRecovery(message: string, retry: () => void): Promise<void> {
  if (isQuitting || !mainWindow || !isMainWindowVisible()) return;
  if (process.env.TSUBASA_NO_ERROR_DIALOG === '1' || app.commandLine.hasSwitch('headless')) return;
  const { signal } = visibilityRequest;
  try {
    const { response } = await dialog.showMessageBox(mainWindow.win, {
      type: 'error',
      title: APP_NAME,
      message,
      buttons: ['Retry', 'Quit'],
      defaultId: 0,
      cancelId: 1,
      signal,
    });
    if (signal.aborted || isQuitting || !isMainWindowVisible()) return;
    if (response === 0) retry();
    else app.quit();
  } catch (err) {
    if (!signal.aborted) console.error('Cannot show desktop recovery dialog:', err);
  }
}

async function recoverDesktopSession(): Promise<void> {
  if (isQuitting || !desktopSessions || desktopSessions.connecting || !serverHost) return;
  beginVisibilityUpdate(false);
  disposeDesktopHeaders?.();
  disposeDesktopHeaders = undefined;
  try {
    const session = await desktopSessions.connect();
    if (isQuitting || !session || !mainWindow || mainWindow.webContents.isDestroyed()) return;
    disposeDesktopHeaders = session.attach(mainWindow.webContents, serverHost.rendererUrl);
    notifyLanWindowStatus();
    updateUiVisibility(isMainWindowVisible());
  } catch (err) {
    if (isQuitting) return;
    console.error('Cannot reconnect to the original Tsubasa server:', err);
    void offerDesktopRecovery('Could not reconnect to the original Tsubasa server.', recoverDesktopSession);
  }
}

function updateUiVisibility(visible: boolean): void {
  if (isQuitting) return;
  const signal = beginVisibilityUpdate(visible);
  const session = desktopSessions?.current;
  if (!session) {
    if (visible) void recoverDesktopSession();
    return;
  }
  const patch = () => session.setVisible(visible);
  const request = visible ? retryDesktopOperation(patch, signal) : patch();
  void request.then(() => {
    if (visible && !signal.aborted && !isQuitting && isMainWindowVisible()) publishUiVisibility(true);
  }).catch((err: unknown) => {
    if (signal.aborted || isQuitting) return;
    console.error('Cannot update desktop visibility:', err);
    if (visible) {
      void offerDesktopRecovery('Could not resume the desktop workspace.', () => updateUiVisibility(true));
    }
  });
}

function createTray(icoFrames: Map<number, Buffer>): void {
  const icon = createTrayIcon(icoFrames, APP_ICON_PATH);
  tray = new Tray(icon);
  tray.setToolTip(lanEnabled ? LAN_TOOLTIP_ACTIVE : APP_NAME);

  trayMenu = new TrayMenuController({
    appName: APP_NAME,
    preloadPath: TRAY_PRELOAD_PATH,
    getState: () => ({
      isDark: resolveIsDarkTheme(),
      autostartEnabled: getAutostartEnabled(),
      autostartAvailable: isAutostartSupported(),
      lanEnabled,
    }),
    beforeOpen: refreshLanStatus,
    onOpenLan: () => {
      openLanWindow();
    },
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
    if (typeof rawTitle !== 'string') return;
    const trimmed = rawTitle.trim();
    if (!trimmed) return;
    if (isMainWindowSender(event.sender)) {
      if (mainWindow && !mainWindow.win.isDestroyed()) {
        mainWindow.win.setTitle(trimmed);
      }
      return;
    }
    if (isLanWindowSender(event.sender) && lanWindow && !lanWindow.win.isDestroyed()) {
      lanWindow.win.setTitle(trimmed);
    }
  });

  ipcMain.on('tsubasa:get-ui-visible', (event) => {
    event.returnValue = isMainWindowSender(event.sender) && uiVisible;
  });

  ipcMain.on('tsubasa:get-theme-choice', (event) => {
    event.returnValue =
      isMainWindowSender(event.sender) || isLanWindowSender(event.sender)
        ? currentThemeChoice
        : 'auto';
  });

  ipcMain.on('tsubasa:set-theme-choice', (event, rawChoice: unknown) => {
    if (!isMainWindowSender(event.sender)) return;
    if (!isValidThemeChoice(rawChoice)) return;
    currentThemeChoice = rawChoice;
    nativeTheme.themeSource = mapThemeChoiceToNativeSource(rawChoice);
    writeDesktopPrefs(homeDir, { themeChoice: rawChoice });
    mainWindow?.refresh();
    lanWindow?.refresh();
    if (lanWindow && !lanWindow.webContents.isDestroyed()) {
      lanWindow.webContents.send('tsubasa:theme-choice', rawChoice);
    }
    trayMenu?.syncState();
  });

  ipcMain.on('tsubasa:close-window', (event) => {
    if (!isLanWindowSender(event.sender)) return;
    if (lanWindow && !lanWindow.win.isDestroyed()) {
      lanWindow.win.close();
    }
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
    lanWindow?.refresh();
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
      if (hasPendingOrOpenLanWindow()) {
        win.showInactive();
        if (lanWindow && !lanWindow.win.isDestroyed() && lanWindow.win.isVisible()) {
          focusLanWindow();
        }
        return;
      }
      win.show();
      if (!webContents.isDestroyed()) {
        webContents.focus();
      }
    };
    fallbackRevealTimer = setTimeout(showOnce, FALLBACK_REVEAL_MS);
    webContents.once('did-finish-load', showOnce);
  }

  disposeDesktopHeaders = desktopSessions?.current?.attach(webContents, host.rendererUrl);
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
    visibilityRequest.abort();
    uiVisible = false;
    teardownPromise = (async () => {
      try {
        const closingSession = desktopSessions?.close();
        desktopSessions = null;
        if (lanWindow && !lanWindow.win.isDestroyed()) {
          lanWindow.win.destroy();
        }
        lanWindow = null;
        disposeDesktopHeaders?.();
        disposeDesktopHeaders = undefined;
        if (closingSession) {
          await closingSession.catch((err: unknown) => console.error('Cannot release desktop session:', err));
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
  app.on('second-instance', (_event, argv) => {
    if (isQuitting) {
      return;
    }
    if (hasLanArg(argv)) {
      if (!startupReady) {
        pendingActivateLan = true;
        return;
      }
      activateLanFromCli();
      return;
    }
    if (!startupReady) {
      pendingRestoreMain = true;
      return;
    }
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

      desktopSessions = createDesktopSessionLifecycle(serverHost, {
        refreshLanStatus,
        onSessionInvalid: recoverDesktopSession,
        onEvent(event) {
          if (isQuitting) return;
          if (event.type === 'lan-status') {
            syncLanState(event.enabled);
            notifyLanWindowStatus();
            return;
          }
          if (event.type === 'open-lan-window') openLanWindow();
        },
      });
      const session = await desktopSessions.connect();
      if (isQuitting || !session) return;
      const icoFrames = readIcoPngFrames(APP_ICON_PATH);
      createTray(icoFrames);
      syncLanState();
      mainWindow = createMainWindow(serverHost);
      void mainWindow.webContents.loadURL(serverHost.rendererUrl).catch((err: unknown) => {
        if (!isQuitting) {
          console.error('Failed to load renderer URL:', err);
        }
      });

      startupReady = true;
      const shouldRestoreMain = pendingRestoreMain;
      const shouldActivateLan = pendingActivateLan;
      pendingRestoreMain = false;
      pendingActivateLan = false;
      if (shouldRestoreMain) {
        restoreMainWindow();
      }
      if (shouldActivateLan) {
        activateLanFromCli();
      }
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
