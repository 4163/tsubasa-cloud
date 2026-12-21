export type DesktopThemeChoice = 'auto' | 'light' | 'dark';

export type DesktopAuthCompletedPayload = Partial<AuthCompletedEvent>;

export interface TsubasaDesktopBridge {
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
