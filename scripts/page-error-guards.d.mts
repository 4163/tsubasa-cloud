import type { Page } from '@playwright/test';

export interface PageErrorRecord {
  kind: 'pageerror' | 'console.error' | 'http>=500';
  message: string;
  url?: string;
  status?: number;
}

export interface AttachPageErrorGuardsOptions {
  allowedConsoleErrors?: ReadonlyArray<RegExp>;
  allowedServerErrorUrls?: ReadonlyArray<RegExp>;
}

export interface PageErrorGuard {
  readonly errors: readonly PageErrorRecord[];
  readonly firstError: Promise<never>;
  race<T>(promise: Promise<T>): Promise<T>;
  throwIfFailed(): void;
  assertNoErrors(): void;
  dispose(): void;
}

export function attachPageErrorGuards(page: Page, options?: AttachPageErrorGuardsOptions): PageErrorGuard;
