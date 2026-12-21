export type CaptureBreakpoint = 'desktop-16x9' | 'mobile';
export type CaptureTheme = 'light' | 'dark';

export interface CaptureViewport {
  readonly width: number;
  readonly height: number;
}

export interface CaptureSurface {
  readonly name: string;
  readonly state: string;
}

export interface CaptureCliOptions {
  url: string | null;
  outDir: string;
  distDir: string;
  surfaces: readonly CaptureSurface[];
}

export const VIEWPORTS: Readonly<Record<CaptureBreakpoint, CaptureViewport>>;
export const THEMES: readonly CaptureTheme[];
export const DEFAULT_SURFACES: readonly CaptureSurface[];

export function buildCaptureFilename(params: {
  state: string;
  breakpoint: CaptureBreakpoint;
  theme: CaptureTheme;
}): string;

export function buildCapturePath(params: {
  outDir: string;
  surface: string;
  state: string;
  breakpoint: CaptureBreakpoint;
  theme: CaptureTheme;
}): string;

export function parseCaptureCliArgs(
  argv: readonly string[],
  repoRoot?: string
): CaptureCliOptions;

export function runCapture(options: CaptureCliOptions): Promise<string[]>;
