/// <reference types="vite/client" />

import 'react';
import type {
  DesktopAuthCompletedPayload,
  DesktopThemeChoice,
  TsubasaDesktopBridge,
} from '../shared/desktop.js';

export type {
  DesktopAuthCompletedPayload,
  DesktopThemeChoice,
  TsubasaDesktopBridge,
};

export interface TsubasaDebugMoveJobSnapshot {
  jobId: string;
  poolId: number;
  status: 'running' | 'done' | 'partial' | 'error';
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
}

export interface TsubasaDebugTabLockSnapshot {
  status: 'checking' | 'active' | 'blocked';
  ownerKind: 'browser' | 'electron';
  authCompleted: DesktopAuthCompletedPayload | null;
  started: boolean;
  lastSeenAuthSeq: number;
}

export interface TsubasaDebugState {
  pendingOpsCount: number;
  inFlightReads: string[];
  accountMoveJobs: TsubasaDebugMoveJobSnapshot[];
  tabLock: TsubasaDebugTabLockSnapshot;
  isIdle: boolean;
}

export interface TsubasaDebugInspector {
  getState(): TsubasaDebugState;
  reset(): Promise<void>;
}

declare global {
  const __APP_VERSION__: string;
  const __DEMO_MODE__: boolean;
  const __TSUBASA_DEBUG__: boolean;
  interface Window {
    tsubasaDesktop?: TsubasaDesktopBridge;
    __tsubasaDebug?: TsubasaDebugInspector;
  }
}

declare module 'react' {
  interface InputHTMLAttributes<T> {
    webkitdirectory?: string | boolean;
    directory?: string | boolean;
  }
}

