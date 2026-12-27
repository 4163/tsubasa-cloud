import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { TrayMenuAction, TrayMenuState } from '../shared/desktop.js';

contextBridge.exposeInMainWorld('tsubasaTrayMenu', {
  onState(callback: (state: TrayMenuState) => void): () => void {
    const listener = (_event: IpcRendererEvent, state: TrayMenuState) => {
      if (state && typeof state === 'object') {
        callback(state);
      }
    };
    ipcRenderer.on('tsubasa:tray-state', listener);
    return () => {
      ipcRenderer.removeListener('tsubasa:tray-state', listener);
    };
  },
  invokeAction(action: TrayMenuAction): void {
    if (action === 'show' || action === 'toggle-autostart' || action === 'toggle-lan' || action === 'quit') {
      ipcRenderer.send('tsubasa:tray-action', action);
    }
  },
  dismiss(): void {
    ipcRenderer.send('tsubasa:tray-dismiss');
  },
});
