import { execFile } from 'node:child_process';
import { app } from 'electron';

export const AUTOSTART_ARG = '--autostart';
export const LAN_ARG = '--lan';

export function hasLanArg(argv: readonly string[]): boolean {
  return argv.includes(LAN_ARG);
}

const WHOAMI_TIMEOUT_MS = 5_000;

export function isAutostartSupported(): boolean {
  return app.isPackaged && process.platform === 'win32';
}

export function getAutostartEnabled(): boolean {
  if (!isAutostartSupported()) {
    return false;
  }
  const settings = app.getLoginItemSettings({
    path: process.execPath,
    args: [AUTOSTART_ARG],
  });
  return Boolean(settings.openAtLogin);
}

export function setAutostartEnabled(enabled: boolean, appUserModelId: string): void {
  if (!isAutostartSupported()) {
    return;
  }
  if (enabled) {
    app.setLoginItemSettings({
      openAtLogin: true,
      enabled: true,
      name: appUserModelId,
      path: process.execPath,
      args: [AUTOSTART_ARG],
    });
    return;
  }
  app.setLoginItemSettings({
    openAtLogin: false,
    name: appUserModelId,
    path: process.execPath,
    args: [AUTOSTART_ARG],
  });
}

export function checkIsElevatedOnWindows(): Promise<boolean> {
  if (process.platform !== 'win32') {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    execFile(
      'whoami',
      ['/groups'],
      { windowsHide: true, timeout: WHOAMI_TIMEOUT_MS },
      (err, stdout) => {
        if (err) {
          resolve(false);
          return;
        }
        const elevated = /\bS-1-16-(?:12288|16384)\b/.test(stdout);
        if (elevated && !app.isPackaged) {
          console.warn(
            '[tsubasa] Running elevated (Administrator). Windows UIPI blocks drag-and-drop from File Explorer; launch from a non-elevated terminal to test external file drops.'
          );
        }
        resolve(elevated);
      }
    );
  });
}
