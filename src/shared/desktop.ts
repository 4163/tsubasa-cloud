export type DesktopThemeChoice = 'auto' | 'light' | 'dark';

export type DesktopAuthCompletedPayload = Partial<AuthCompletedEvent>;

export type DesktopDownloadState = 'preparing' | 'progressing' | 'completed' | 'cancelled' | 'failed';

export interface DesktopDownloadItem {
  id: string;
  filename: string;
  state: DesktopDownloadState;
  receivedBytes: number;
  totalBytes: number;
  error?: string;
}

export type DesktopDownloadRequest = {
  id: string;
  filename: string;
} & (
  | { kind: 'file'; fileId: string; poolId: number }
  | { kind: 'archive'; ticket: string }
);

export interface DesktopDownloadBridge {
  startDownload(request: DesktopDownloadRequest): Promise<boolean>;
  cancelDownload(id: string): Promise<boolean>;
  revealDownload(id: string): Promise<boolean>;
  dismissDownload(id: string): Promise<boolean>;
  onDownloadUpdated(callback: (item: DesktopDownloadItem) => void): () => void;
}

export interface TsubasaDesktopBridge extends DesktopDownloadBridge {
  readonly isElectron: true;
  setTitle(title: string): void;
  getThemeChoice(): DesktopThemeChoice;
  setThemeChoice(choice: DesktopThemeChoice): void;
  isElevated?(): Promise<boolean>;
  onAuthCompleted(callback: (payload: DesktopAuthCompletedPayload) => void): () => void;
}

export interface AuthCompletedEvent {
  authGeneration: string;
  seq: number;
  account: string;
  poolId: number;
  conflicts: number;
}

export type TrayMenuAction = 'show' | 'toggle-autostart' | 'quit';

export interface TrayMenuState {
  isDark: boolean;
  autostartEnabled: boolean;
  autostartAvailable: boolean;
}
