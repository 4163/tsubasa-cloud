import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type {
  DesktopAuthCompletedPayload,
  DesktopDownloadItem,
  DesktopThemeChoice,
  TsubasaDesktopBridge,
} from '../shared/desktop.js';

contextBridge.exposeInMainWorld('tsubasaDesktop', {
  isElectron: true as const,
  setTitle(title: string): void {
    if (typeof title === 'string') {
      ipcRenderer.send('tsubasa:set-title', title);
    }
  },
  getUiVisible(): boolean {
    return ipcRenderer.sendSync('tsubasa:get-ui-visible') === true;
  },
  onUiVisibilityChanged(callback: (visible: boolean) => void): () => void {
    const listener = (_event: IpcRendererEvent, visible: unknown) => {
      if (typeof visible === 'boolean') callback(visible);
    };
    ipcRenderer.on('tsubasa:ui-visible', listener);
    return () => { ipcRenderer.removeListener('tsubasa:ui-visible', listener); };
  },
  getThemeChoice(): DesktopThemeChoice {
    const choice: unknown = ipcRenderer.sendSync('tsubasa:get-theme-choice');
    return choice === 'auto' || choice === 'light' || choice === 'dark' ? choice : 'auto';
  },
  setThemeChoice(choice: DesktopThemeChoice): void {
    if (choice === 'auto' || choice === 'light' || choice === 'dark') {
      ipcRenderer.send('tsubasa:set-theme-choice', choice);
    }
  },
  onThemeChoiceChanged(callback: (choice: DesktopThemeChoice) => void): () => void {
    const listener = (_event: IpcRendererEvent, choice: unknown) => {
      if (choice === 'auto' || choice === 'light' || choice === 'dark') {
        callback(choice);
      }
    };
    ipcRenderer.on('tsubasa:theme-choice', listener);
    return () => {
      ipcRenderer.removeListener('tsubasa:theme-choice', listener);
    };
  },
  onLanStatusChanged(callback: () => void): () => void {
    const listener = () => {
      callback();
    };
    ipcRenderer.on('tsubasa:lan-status', listener);
    return () => {
      ipcRenderer.removeListener('tsubasa:lan-status', listener);
    };
  },
  closeWindow(): void {
    ipcRenderer.send('tsubasa:close-window');
  },
  isElevated(): Promise<boolean> {
    return ipcRenderer.invoke('tsubasa:is-elevated');
  },
  startDownload(request) {
    return ipcRenderer.invoke('tsubasa:download-start', request);
  },
  pauseDownload(id) {
    return ipcRenderer.invoke('tsubasa:download-pause', id);
  },
  resumeDownload(id) {
    return ipcRenderer.invoke('tsubasa:download-resume', id);
  },
  cancelDownload(id) {
    return ipcRenderer.invoke('tsubasa:download-cancel', id);
  },
  revealDownload(id) {
    return ipcRenderer.invoke('tsubasa:download-reveal', id);
  },
  dismissDownload(id) {
    return ipcRenderer.invoke('tsubasa:download-dismiss', id);
  },
  onDownloadUpdated(callback) {
    const listener = (_event: IpcRendererEvent, item: DesktopDownloadItem) => callback(item);
    ipcRenderer.on('tsubasa:download-updated', listener);
    return () => {
      ipcRenderer.removeListener('tsubasa:download-updated', listener);
    };
  },
  onAuthCompleted(callback: (payload: DesktopAuthCompletedPayload) => void): () => void {
    const listener = (_event: IpcRendererEvent, payload: DesktopAuthCompletedPayload) => {
      callback(payload ?? {});
    };
    ipcRenderer.on('tsubasa:auth-completed', listener);
    return () => {
      ipcRenderer.removeListener('tsubasa:auth-completed', listener);
    };
  },
} satisfies TsubasaDesktopBridge);
