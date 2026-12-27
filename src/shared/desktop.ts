export type DesktopThemeChoice = 'auto' | 'light' | 'dark';

export type DesktopAuthCompletedPayload = Partial<AuthCompletedEvent>;

export type DesktopDownloadState =
  | 'preparing' | 'progressing' | 'paused' | 'interrupted'
  | 'completed' | 'cancelled' | 'failed';

export interface DesktopDownloadItem {
  id: string;
  filename: string;
  state: DesktopDownloadState;
  receivedBytes: number;
  totalBytes: number;
  error?: string;
}

export function isActiveDesktopDownload({ state }: DesktopDownloadItem): boolean {
  return state === 'preparing' || state === 'progressing' || state === 'paused' || state === 'interrupted';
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
  pauseDownload(id: string): Promise<boolean>;
  resumeDownload(id: string): Promise<boolean>;
  cancelDownload(id: string): Promise<boolean>;
  revealDownload(id: string): Promise<boolean>;
  dismissDownload(id: string): Promise<boolean>;
  onDownloadUpdated(callback: (item: DesktopDownloadItem) => void): () => void;
}

export interface TsubasaDesktopBridge extends DesktopDownloadBridge {
  readonly isElectron: true;
  setTitle(title: string): void;
  getThemeChoice(): DesktopThemeChoice;
  getUiVisible(): boolean;
  onUiVisibilityChanged(callback: (visible: boolean) => void): () => void;
  setThemeChoice(choice: DesktopThemeChoice): void;
  onThemeChoiceChanged?(callback: (choice: DesktopThemeChoice) => void): () => void;
  onLanStatusChanged?(callback: () => void): () => void;
  closeWindow?(): void;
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

export type TrayMenuAction = 'show' | 'toggle-autostart' | 'open-lan' | 'quit';

export interface TrayMenuState {
  isDark: boolean;
  autostartEnabled: boolean;
  autostartAvailable: boolean;
  lanEnabled: boolean;
}
