import {
  BrowserWindow,
  ipcMain,
  screen,
  type IpcMainEvent,
  type Rectangle,
  type Tray,
} from 'electron';
import type { TrayMenuState } from '../shared/desktop.js';
import { buildTrayMenuHtml, DARK_SURFACE, LIGHT_SURFACE } from './trayMenuTemplate.js';

export interface TrayMenuOptions {
  appName: string;
  preloadPath: string;
  getState: () => TrayMenuState;
  beforeOpen: () => Promise<void>;
  onOpenLan: () => void;
  onShow: () => void;
  onToggleAutostart: () => void;
  onQuit: () => void;
}

const MENU_WIDTH = 224;
const MENU_HEIGHT = 99;
const BLUR_DEBOUNCE_MS = 200;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

function computePopupBounds(tray: Tray): Rectangle {
  const rawBounds = tray.getBounds();
  const hasTrayRect = rawBounds.width > 0 && rawBounds.height > 0;
  const cursor = hasTrayRect ? null : screen.getCursorScreenPoint();
  const anchor: Rectangle = hasTrayRect
    ? rawBounds
    : { x: cursor!.x, y: cursor!.y, width: 0, height: 0 };

  const anchorCenter = {
    x: Math.round(anchor.x + anchor.width / 2),
    y: Math.round(anchor.y + anchor.height / 2),
  };

  const display = screen.getDisplayNearestPoint(anchorCenter);
  const { x: bX, y: bY, width: bW, height: bH } = display.workArea;

  const preferredX = anchorCenter.x;
  const rawX = preferredX + MENU_WIDTH > bX + bW ? anchorCenter.x - MENU_WIDTH : preferredX;
  const x = clamp(rawX, bX, bX + bW - MENU_WIDTH);

  const preferredY = anchorCenter.y - MENU_HEIGHT;
  const rawY = preferredY < bY ? anchorCenter.y : preferredY;
  const y = clamp(rawY, bY, bY + bH - MENU_HEIGHT);

  return { x, y, width: MENU_WIDTH, height: MENU_HEIGHT };
}

export class TrayMenuController {
  private readonly options: TrayMenuOptions;
  private readonly htmlDataUrl: string;
  private window: BrowserWindow | null = null;
  private loadPromise: Promise<void> | null = null;
  private lastBlurHideAt = 0;
  private destroyed = false;

  private readonly handleActionIpc = (event: IpcMainEvent, rawAction: unknown): void => {
    if (!this.window || this.window.isDestroyed() || event.sender !== this.window.webContents) {
      return;
    }
    if (rawAction !== 'show' && rawAction !== 'toggle-autostart' && rawAction !== 'open-lan' && rawAction !== 'quit') {
      return;
    }
    this.hide();
    if (rawAction === 'show') {
      this.options.onShow();
      return;
    }
    if (rawAction === 'toggle-autostart') {
      this.options.onToggleAutostart();
      return;
    }
    if (rawAction === 'open-lan') {
      this.options.onOpenLan();
      return;
    }
    this.options.onQuit();
  };

  private readonly handleDismissIpc = (event: IpcMainEvent): void => {
    if (!this.window || this.window.isDestroyed() || event.sender !== this.window.webContents) {
      return;
    }
    this.hide();
  };

  constructor(options: TrayMenuOptions) {
    this.options = options;
    const html = buildTrayMenuHtml(options.appName);
    this.htmlDataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    ipcMain.on('tsubasa:tray-action', this.handleActionIpc);
    ipcMain.on('tsubasa:tray-dismiss', this.handleDismissIpc);

    this.ensureWindow();
  }

  private ensureWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) {
      return this.window;
    }

    const initialState = this.options.getState();
    const win = new BrowserWindow({
      width: MENU_WIDTH,
      height: MENU_HEIGHT,
      frame: false,
      thickFrame: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      focusable: true,
      transparent: false,
      backgroundColor: initialState.isDark ? DARK_SURFACE : LIGHT_SURFACE,
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    win.removeMenu();
    win.setAlwaysOnTop(true, 'screen-saver');

    win.on('blur', () => {
      if (!win.isDestroyed() && win.isVisible()) {
        this.lastBlurHideAt = Date.now();
        win.hide();
      }
    });

    win.on('closed', () => {
      if (this.window === win) {
        this.window = null;
        this.loadPromise = null;
      }
    });

    this.window = win;
    this.loadPromise = win
      .loadURL(this.htmlDataUrl)
      .then(() => {
        if (!win.isDestroyed()) {
          this.pushState(win, this.options.getState());
        }
      })
      .catch((err: unknown) => {
        if (!this.destroyed && !win.isDestroyed()) {
          console.warn(
            'Failed to load tray menu:',
            err instanceof Error ? err.message : String(err)
          );
        }
        if (!win.isDestroyed()) {
          win.destroy();
        }
        if (this.window === win) {
          this.window = null;
          this.loadPromise = null;
        }
      });

    return win;
  }

  private pushState(win: BrowserWindow, state: TrayMenuState): void {
    win.setBackgroundColor(state.isDark ? DARK_SURFACE : LIGHT_SURFACE);
    win.webContents.send('tsubasa:tray-state', state);
  }

  syncState(): void {
    if (this.destroyed || !this.window || this.window.isDestroyed()) {
      return;
    }
    this.pushState(this.window, this.options.getState());
  }

  hide(): void {
    if (this.window && !this.window.isDestroyed() && this.window.isVisible()) {
      this.window.hide();
    }
  }

  async toggle(tray: Tray): Promise<void> {
    if (this.destroyed) {
      return;
    }

    const win = this.ensureWindow();
    if (win.isVisible()) {
      win.hide();
      return;
    }

    if (Date.now() - this.lastBlurHideAt < BLUR_DEBOUNCE_MS) {
      return;
    }

    if (this.loadPromise) {
      await this.loadPromise;
    }
    if (this.destroyed || win.isDestroyed()) {
      return;
    }

    await this.options.beforeOpen();
    if (this.destroyed || win.isDestroyed()) return;
    this.pushState(win, this.options.getState());
    const bounds = computePopupBounds(tray);
    win.setBounds(bounds, false);
    win.show();
    win.focus();
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    ipcMain.removeListener('tsubasa:tray-action', this.handleActionIpc);
    ipcMain.removeListener('tsubasa:tray-dismiss', this.handleDismissIpc);
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
    this.loadPromise = null;
  }
}
