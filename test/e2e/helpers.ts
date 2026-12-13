import fs from 'node:fs';
import path from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import type { AxeResults } from 'axe-core';
import type { ConsoleMessage, Page, Response } from '@playwright/test';
import { preview } from 'vite';
import { getPackageRootDir } from '../../src/server/paths.js';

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

function formatPageErrors(errors: readonly PageErrorRecord[]): string {
  return `Unexpected page runtime errors (${errors.length}):\n${errors
    .map((err, idx) => `  ${idx + 1}. [${err.kind}] ${err.message}`)
    .join('\n')}`;
}

export function attachPageErrorGuards(
  page: Page,
  options: AttachPageErrorGuardsOptions = {}
): PageErrorGuard {
  const allowedConsoleErrors = options.allowedConsoleErrors ?? [];
  const allowedServerErrorUrls = options.allowedServerErrorUrls ?? [];
  const errors: PageErrorRecord[] = [];
  let rejectFirstError: ((err: Error) => void) | null = null;
  let rejected = false;

  const firstError = new Promise<never>((_resolve, reject) => {
    rejectFirstError = reject;
  });
  firstError.catch(() => {});

  const recordError = (entry: PageErrorRecord) => {
    errors.push(entry);
    if (!rejected && rejectFirstError) {
      rejected = true;
      rejectFirstError(new Error(formatPageErrors(errors)));
    }
  };

  const onPageError = (err: Error) => {
    recordError({
      kind: 'pageerror',
      message: err.stack || err.message || String(err),
    });
  };

  const onConsole = (msg: ConsoleMessage) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (allowedConsoleErrors.some((pattern) => pattern.test(text))) {
      return;
    }
    recordError({
      kind: 'console.error',
      message: text,
    });
  };

  const onResponse = (res: Response) => {
    const status = res.status();
    if (status < 500) return;
    const url = res.url();
    if (allowedServerErrorUrls.some((pattern) => pattern.test(url))) {
      return;
    }
    recordError({
      kind: 'http>=500',
      message: `HTTP ${status} ${url}`,
      url,
      status,
    });
  };

  page.on('pageerror', onPageError);
  page.on('console', onConsole);
  page.on('response', onResponse);

  const throwIfFailed = () => {
    if (errors.length > 0) {
      throw new Error(formatPageErrors(errors));
    }
  };

  return {
    errors,
    firstError,
    async race<T>(promise: Promise<T>): Promise<T> {
      throwIfFailed();
      return Promise.race([promise, firstError]);
    },
    throwIfFailed,
    assertNoErrors: throwIfFailed,
    dispose() {
      page.off('pageerror', onPageError);
      page.off('console', onConsole);
      page.off('response', onResponse);
    },
  };
}

export interface WaitForWorkspaceIdleOptions {
  timeoutMs?: number;
  requireDebugHook?: boolean;
  errorGuard?: PageErrorGuard;
}

export async function waitForWorkspaceIdle(
  page: Page,
  options: WaitForWorkspaceIdleOptions = {}
): Promise<void> {
  const timeout = options.timeoutMs ?? 15_000;
  const requireDebugHook = options.requireDebugHook ?? false;
  const run = <T>(work: Promise<T>) =>
    options.errorGuard ? options.errorGuard.race(work) : work;

  await run(
    page
      .locator('[aria-label="Loading workspace"]')
      .waitFor({ state: 'hidden', timeout })
  );
  await run(page.getByRole('banner').waitFor({ state: 'visible', timeout }));
  await run(
    page.waitForFunction(
      (mustHaveDebug: boolean) => {
        const grids = Array.from(document.querySelectorAll<HTMLElement>('[role="grid"]'));
        const activeGrid = grids.find(
          (el) => !el.closest('[inert]') && el.getBoundingClientRect().width > 0
        );
        if (!activeGrid) return false;
        if (activeGrid.getAttribute('aria-busy') === 'true') return false;

        const debugHook = window.__tsubasaDebug;
        if (mustHaveDebug) {
          return Boolean(debugHook && debugHook.getState().isIdle);
        }
        return !debugHook || debugHook.getState().isIdle;
      },
      requireDebugHook,
      { timeout }
    )
  );
  await run(
    page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
    })
  );
  options.errorGuard?.throwIfFailed();
}

export async function applyTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  const label = theme === 'dark' ? 'Dark mode' : 'Light mode';
  await page.getByRole('button', { name: label }).click();
  await page.waitForFunction(
    (expected: string) => {
      const htmlTheme = document.documentElement.getAttribute('data-theme');
      const shell = document.querySelector<HTMLElement>('#root > [data-theme]');
      const shellTheme = shell ? shell.getAttribute('data-theme') : expected;
      return htmlTheme === expected && shellTheme === expected;
    },
    theme,
    { timeout: 10_000 }
  );
}

export type ShellGeometryTarget = 'ghost' | 'live';

export interface ShellGeometryMeasurement {
  target: ShellGeometryTarget;
  viewport: { width: number; height: number };
  theme: 'light' | 'dark';
  pointerEvents: string;
  canvasBg: string;
  surfaceBg: string;
  tableSurfaceBg: string;
  sidebarVisible: boolean;
  sidebarWidth: number;
  ditherVisible: boolean;
  ditherWidth: number;
  headerHeight: number;
  headerLeft: number;
  headerWidth: number;
  actionPortalHeight: number;
  actionPortalWidth: number;
  tableHeaderVisible: boolean;
  tableHeaderHeight: number;
  tableHeaderTracksPx: number[];
  firstRowHeight: number;
  firstRowMainTracksPx: number[];
  docScrollWidth: number;
  docClientWidth: number;
}

export interface AssertGeometryParityOptions {
  tolerancePx?: number;
  requireGhostPointerEventsNone?: boolean;
  expectedRowHeightPx?: number;
  checkTrackWidths?: boolean;
}

export async function measureShellGeometry(
  page: Page,
  target: ShellGeometryTarget
): Promise<ShellGeometryMeasurement> {
  return page.evaluate((mode: ShellGeometryTarget): ShellGeometryMeasurement => {
    const parsePixelTracks = (template: string): number[] => {
      if (!template || template === 'none') return [];
      return template
        .trim()
        .split(/\s+/)
        .map((token) => Number.parseFloat(token))
        .filter((value) => Number.isFinite(value));
    };

    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const theme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
    const docScrollWidth = document.documentElement.scrollWidth;
    const docClientWidth = document.documentElement.clientWidth;

    if (mode === 'ghost') {
      const root = document.querySelector<HTMLElement>(
        '[aria-label="Loading workspace"] > div[aria-hidden="true"], [data-theme] > div[aria-hidden="true"]'
      );
      if (!root) {
        throw new Error('GhostWorkspaceBackdrop root element not found in DOM.');
      }

      const rootStyle = getComputedStyle(root);
      const sidebar = root.querySelector<HTMLElement>(':scope > aside');
      const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : null;
      const sidebarVisible = Boolean(
        sidebar && getComputedStyle(sidebar).display !== 'none' && sidebarRect && sidebarRect.width > 0
      );

      const main = root.querySelector<HTMLElement>(':scope > aside + div');
      if (!main) {
        throw new Error('GhostWorkspaceBackdrop main container not found.');
      }

      const dither = main.querySelector<HTMLElement>(':scope > div[aria-hidden="true"]');
      const ditherRect = dither ? dither.getBoundingClientRect() : null;
      const ditherVisible = Boolean(
        dither && getComputedStyle(dither).display !== 'none' && ditherRect && ditherRect.width > 0
      );

      const header = main.querySelector<HTMLElement>(':scope > header');
      if (!header) {
        throw new Error('GhostWorkspaceBackdrop header not found.');
      }
      const headerRect = header.getBoundingClientRect();
      const surfaceBg = getComputedStyle(header).backgroundColor;

      const portal = main.querySelector<HTMLElement>(':scope > header + div');
      if (!portal) {
        throw new Error('GhostWorkspaceBackdrop action portal not found.');
      }
      const portalRect = portal.getBoundingClientRect();

      const table = main.querySelector<HTMLElement>(':scope > header + div + div');
      if (!table) {
        throw new Error('GhostWorkspaceBackdrop table container not found.');
      }
      const tableSurfaceBg = getComputedStyle(table).backgroundColor;

      const tableHeader = table.children[0] instanceof HTMLElement ? table.children[0] : null;
      const tableHeaderStyle = tableHeader ? getComputedStyle(tableHeader) : null;
      const tableHeaderRect = tableHeader ? tableHeader.getBoundingClientRect() : null;
      const tableHeaderVisible = Boolean(
        tableHeader &&
          tableHeaderStyle &&
          tableHeaderStyle.display !== 'none' &&
          tableHeaderRect &&
          tableHeaderRect.height > 0
      );

      const firstRow = table.children[1] instanceof HTMLElement ? table.children[1] : null;
      if (!firstRow) {
        throw new Error('GhostWorkspaceBackdrop first placeholder row not found.');
      }
      const firstRowMain = firstRow.children[1] instanceof HTMLElement ? firstRow.children[1] : null;

      return {
        target: 'ghost',
        viewport,
        theme,
        pointerEvents: rootStyle.pointerEvents,
        canvasBg: rootStyle.backgroundColor,
        surfaceBg,
        tableSurfaceBg,
        sidebarVisible,
        sidebarWidth: sidebarVisible && sidebarRect ? sidebarRect.width : 0,
        ditherVisible,
        ditherWidth: ditherVisible && ditherRect ? ditherRect.width : 0,
        headerHeight: headerRect.height,
        headerLeft: headerRect.left,
        headerWidth: headerRect.width,
        actionPortalHeight: portalRect.height,
        actionPortalWidth: portalRect.width,
        tableHeaderVisible,
        tableHeaderHeight: tableHeaderVisible && tableHeaderRect ? tableHeaderRect.height : 0,
        tableHeaderTracksPx:
          tableHeaderVisible && tableHeaderStyle
            ? parsePixelTracks(tableHeaderStyle.gridTemplateColumns)
            : [],
        firstRowHeight: firstRow.getBoundingClientRect().height,
        firstRowMainTracksPx: firstRowMain
          ? parsePixelTracks(getComputedStyle(firstRowMain).gridTemplateColumns)
          : [],
        docScrollWidth,
        docClientWidth,
      };
    }

    const root = document.querySelector<HTMLElement>('#root > [data-theme]');
    if (!root) {
      throw new Error('Live workspace shell root (#root > [data-theme]) not found.');
    }

    const rootStyle = getComputedStyle(root);
    const sidebar = root.querySelector<HTMLElement>(':scope > aside');
    const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : null;
    const sidebarVisible = Boolean(
      sidebar && getComputedStyle(sidebar).display !== 'none' && sidebarRect && sidebarRect.width > 0
    );

    const main = root.querySelector<HTMLElement>(
      ':scope > aside + div, :scope > dialog#mobile-sidebar-dialog + div'
    );
    if (!main) {
      throw new Error('Live workspace main container not found.');
    }

    const dither = main.querySelector<HTMLElement>(':scope > div[aria-hidden="true"]');
    const ditherRect = dither ? dither.getBoundingClientRect() : null;
    const ditherVisible = Boolean(
      dither && getComputedStyle(dither).display !== 'none' && ditherRect && ditherRect.width > 0
    );

    const header = main.querySelector<HTMLElement>('header');
    if (!header) {
      throw new Error('Live workspace header not found.');
    }
    const headerRect = header.getBoundingClientRect();
    const surfaceBg = getComputedStyle(header).backgroundColor;

    const portal = header.nextElementSibling instanceof HTMLElement ? header.nextElementSibling : null;
    if (!portal) {
      throw new Error('Live workspace ActionPortal not found.');
    }
    const portalRect = portal.getBoundingClientRect();

    const grids = Array.from(main.querySelectorAll<HTMLElement>('[role="grid"]'));
    const grid = grids.find((el) => !el.closest('[inert]'));
    if (!grid) {
      throw new Error('Active live FileTable [role="grid"] not found.');
    }
    const tableSurfaceBg = getComputedStyle(grid).backgroundColor;

    const tableHeader = grid.querySelector<HTMLElement>(':scope > [role="row"][aria-rowindex="1"]');
    const tableHeaderStyle = tableHeader ? getComputedStyle(tableHeader) : null;
    const tableHeaderRect = tableHeader ? tableHeader.getBoundingClientRect() : null;
    const tableHeaderVisible = Boolean(
      tableHeader &&
        tableHeaderStyle &&
        tableHeaderStyle.display !== 'none' &&
        tableHeaderRect &&
        tableHeaderRect.height > 0
    );

    const firstRow = grid.querySelector<HTMLElement>(
      '[data-file-table-viewport="true"] [role="row"][aria-rowindex="2"]'
    );
    const firstRowMain = firstRow?.querySelector<HTMLElement>('[data-row="true"]') ?? null;

    return {
      target: 'live',
      viewport,
      theme,
      pointerEvents: rootStyle.pointerEvents,
      canvasBg: rootStyle.backgroundColor,
      surfaceBg,
      tableSurfaceBg,
      sidebarVisible,
      sidebarWidth: sidebarVisible && sidebarRect ? sidebarRect.width : 0,
      ditherVisible,
      ditherWidth: ditherVisible && ditherRect ? ditherRect.width : 0,
      headerHeight: headerRect.height,
      headerLeft: headerRect.left,
      headerWidth: headerRect.width,
      actionPortalHeight: portalRect.height,
      actionPortalWidth: portalRect.width,
      tableHeaderVisible,
      tableHeaderHeight: tableHeaderVisible && tableHeaderRect ? tableHeaderRect.height : 0,
      tableHeaderTracksPx:
        tableHeaderVisible && tableHeaderStyle
          ? parsePixelTracks(tableHeaderStyle.gridTemplateColumns)
          : [],
      firstRowHeight: firstRow ? firstRow.getBoundingClientRect().height : 0,
      firstRowMainTracksPx: firstRowMain
        ? parsePixelTracks(getComputedStyle(firstRowMain).gridTemplateColumns)
        : [],
      docScrollWidth,
      docClientWidth,
    };
  }, target);
}

export function assertGeometryParity(
  ghost: ShellGeometryMeasurement,
  live: ShellGeometryMeasurement,
  options: AssertGeometryParityOptions = {}
): void {
  const tolerancePx = options.tolerancePx ?? 1;
  const requireGhostPointerEventsNone = options.requireGhostPointerEventsNone ?? true;
  const checkTrackWidths = options.checkTrackWidths ?? true;
  const failures: string[] = [];

  const checkEqual = <T>(label: string, actual: T, expected: T) => {
    if (actual !== expected) {
      failures.push(`${label}: ghost=${String(actual)} vs live=${String(expected)}`);
    }
  };

  const checkClose = (label: string, a: number, b: number) => {
    if (Math.abs(a - b) > tolerancePx) {
      failures.push(`${label}: ghost=${a.toFixed(2)}px vs live=${b.toFixed(2)}px (tol=${tolerancePx}px)`);
    }
  };

  if (ghost.target !== 'ghost') {
    failures.push(`Expected ghost measurement target='ghost', got '${ghost.target}'`);
  }
  if (live.target !== 'live') {
    failures.push(`Expected live measurement target='live', got '${live.target}'`);
  }
  checkEqual('theme', ghost.theme, live.theme);
  checkEqual('viewport.width', ghost.viewport.width, live.viewport.width);
  checkEqual('viewport.height', ghost.viewport.height, live.viewport.height);

  if (requireGhostPointerEventsNone && ghost.pointerEvents !== 'none') {
    failures.push(`ghost.pointerEvents expected 'none', got '${ghost.pointerEvents}'`);
  }

  if (ghost.docScrollWidth > ghost.docClientWidth) {
    failures.push(`ghost horizontal overflow: scrollWidth=${ghost.docScrollWidth} > clientWidth=${ghost.docClientWidth}`);
  }
  if (live.docScrollWidth > live.docClientWidth) {
    failures.push(`live horizontal overflow: scrollWidth=${live.docScrollWidth} > clientWidth=${live.docClientWidth}`);
  }

  checkEqual('canvasBg', ghost.canvasBg, live.canvasBg);
  checkEqual('surfaceBg', ghost.surfaceBg, live.surfaceBg);
  checkEqual('tableSurfaceBg', ghost.tableSurfaceBg, live.tableSurfaceBg);

  checkEqual('sidebarVisible', ghost.sidebarVisible, live.sidebarVisible);
  checkClose('sidebarWidth', ghost.sidebarWidth, live.sidebarWidth);
  checkEqual('ditherVisible', ghost.ditherVisible, live.ditherVisible);
  checkClose('ditherWidth', ghost.ditherWidth, live.ditherWidth);
  checkClose('headerHeight', ghost.headerHeight, live.headerHeight);
  checkClose('headerLeft', ghost.headerLeft, live.headerLeft);
  checkClose('headerWidth', ghost.headerWidth, live.headerWidth);
  checkClose('actionPortalHeight', ghost.actionPortalHeight, live.actionPortalHeight);
  checkClose('actionPortalWidth', ghost.actionPortalWidth, live.actionPortalWidth);
  checkEqual('tableHeaderVisible', ghost.tableHeaderVisible, live.tableHeaderVisible);
  checkClose('tableHeaderHeight', ghost.tableHeaderHeight, live.tableHeaderHeight);

  if (live.firstRowHeight <= 0) {
    failures.push('live.firstRowHeight must be > 0 (seed at least one visible row before comparing parity)');
  } else {
    checkClose('firstRowHeight', ghost.firstRowHeight, live.firstRowHeight);
  }

  if (options.expectedRowHeightPx !== undefined) {
    checkClose('ghost.firstRowHeight vs expected', ghost.firstRowHeight, options.expectedRowHeightPx);
    if (live.firstRowHeight > 0) {
      checkClose('live.firstRowHeight vs expected', live.firstRowHeight, options.expectedRowHeightPx);
    }
  }

  if (checkTrackWidths && ghost.tableHeaderVisible && live.tableHeaderVisible) {
    if (
      ghost.tableHeaderTracksPx.length === 0 ||
      ghost.tableHeaderTracksPx.length !== live.tableHeaderTracksPx.length
    ) {
      failures.push(
        `tableHeaderTracksPx length mismatch: ghost=${ghost.tableHeaderTracksPx.length} vs live=${live.tableHeaderTracksPx.length}`
      );
    } else {
      for (let i = 0; i < ghost.tableHeaderTracksPx.length; i += 1) {
        checkClose(
          `tableHeaderTracksPx[${i}]`,
          ghost.tableHeaderTracksPx[i],
          live.tableHeaderTracksPx[i]
        );
      }
    }
  }

  if (checkTrackWidths) {
    if (
      live.firstRowMainTracksPx.length === 0 ||
      ghost.firstRowMainTracksPx.length !== live.firstRowMainTracksPx.length
    ) {
      failures.push(
        `firstRowMainTracksPx length mismatch: ghost=${ghost.firstRowMainTracksPx.length} vs live=${live.firstRowMainTracksPx.length}`
      );
    } else {
      for (let i = 0; i < ghost.firstRowMainTracksPx.length; i += 1) {
        checkClose(
          `firstRowMainTracksPx[${i}]`,
          ghost.firstRowMainTracksPx[i],
          live.firstRowMainTracksPx[i]
        );
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `GhostWorkspaceBackdrop vs live shell geometry parity failed (${ghost.viewport.width}x${ghost.viewport.height}, ${ghost.theme}):\n  - ${failures.join('\n  - ')}`
    );
  }
}

export interface RunAxeAuditOptions {
  include?: string[];
  exclude?: string[];
  disableRules?: string[];
  failImpacts?: ReadonlyArray<'critical' | 'serious' | 'moderate' | 'minor'>;
}

export async function runAxeAudit(
  page: Page,
  options: RunAxeAuditOptions = {}
): Promise<AxeResults> {
  const builder = new AxeBuilder({ page });
  for (const selector of options.include ?? []) {
    builder.include(selector);
  }
  for (const selector of options.exclude ?? []) {
    builder.exclude(selector);
  }
  if (options.disableRules && options.disableRules.length > 0) {
    builder.disableRules(options.disableRules);
  }

  const results = await builder.analyze();
  const failImpacts = new Set<string>(options.failImpacts ?? ['critical', 'serious']);
  const blocking = results.violations.filter((v) => v.impact && failImpacts.has(v.impact));

  if (blocking.length > 0) {
    const details = blocking
      .map((violation) => {
        const targets = violation.nodes
          .slice(0, 5)
          .map((node) => `${node.target.join(' ')} (${node.failureSummary ?? 'no summary'})`)
          .join('; ');
        return `[${violation.impact}] ${violation.id}: ${violation.help} -> ${targets}`;
      })
      .join('\n');
    throw new Error(`Axe accessibility audit failed with ${blocking.length} violation(s):\n${details}`);
  }

  return results;
}

export interface ContrastSample {
  selector: string;
  text: string;
  fg: string;
  bg: string;
  ratio: number;
}

export interface AssertWcagContrastOptions {
  rootSelector?: string;
  minRatio?: number;
  includeSelectors?: readonly string[];
}

interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseCssRgba(value: string): RgbaColor {
  const match = value
    .trim()
    .match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
  if (!match) {
    throw new Error(`Unable to parse CSS RGB/RGBA color: "${value}"`);
  }
  return {
    r: Number.parseFloat(match[1]),
    g: Number.parseFloat(match[2]),
    b: Number.parseFloat(match[3]),
    a: match[4] !== undefined ? Number.parseFloat(match[4]) : 1,
  };
}

function compositeOver(top: RgbaColor, bottom: RgbaColor): RgbaColor {
  const alpha = top.a + bottom.a * (1 - top.a);
  if (alpha <= 0) {
    return { r: 0, g: 0, b: 0, a: 0 };
  }
  return {
    r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / alpha,
    g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / alpha,
    b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / alpha,
    a: alpha,
  };
}

function relativeLuminance(color: RgbaColor): number {
  const toLinear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(color.r) + 0.7152 * toLinear(color.g) + 0.0722 * toLinear(color.b);
}

export function computeContrastRatio(fgRgba: string, bgRgba: string): number {
  const fgParsed = parseCssRgba(fgRgba);
  const bgParsed = parseCssRgba(bgRgba);
  const fgOpaque = fgParsed.a < 1 ? compositeOver(fgParsed, bgParsed) : fgParsed;
  const l1 = relativeLuminance(fgOpaque);
  const l2 = relativeLuminance(bgParsed);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

const DEFAULT_CONTRAST_SELECTORS = [
  'h1',
  'h2',
  'h3',
  'nav button',
  '[role="columnheader"]',
  '[role="gridcell"]',
  'header button',
  'header a',
  'dialog[open] button',
  'dialog[open] p',
  'dialog[open] label',
] as const;

export async function assertWcagContrast(
  page: Page,
  options: AssertWcagContrastOptions = {}
): Promise<ContrastSample[]> {
  const rootSelector = options.rootSelector ?? '#root';
  const minRatio = options.minRatio ?? 7.0;
  const selectors = options.includeSelectors ?? DEFAULT_CONTRAST_SELECTORS;

  const rawSamples = await page.evaluate(
    ({ rootSel, targetSelectors }) => {
      const root = document.querySelector<HTMLElement>(rootSel);
      if (!root) {
        throw new Error(`Contrast audit root "${rootSel}" not found.`);
      }

      const parseColor = (raw: string): [number, number, number, number] | null => {
        const m = raw
          .trim()
          .match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i);
        if (!m) return null;
        return [
          Number.parseFloat(m[1]),
          Number.parseFloat(m[2]),
          Number.parseFloat(m[3]),
          m[4] !== undefined ? Number.parseFloat(m[4]) : 1,
        ];
      };

      const composite = (
        top: [number, number, number, number],
        bottom: [number, number, number, number]
      ): [number, number, number, number] => {
        const alpha = top[3] + bottom[3] * (1 - top[3]);
        if (alpha <= 0) return [0, 0, 0, 0];
        return [
          (top[0] * top[3] + bottom[0] * bottom[3] * (1 - top[3])) / alpha,
          (top[1] * top[3] + bottom[1] * bottom[3] * (1 - top[3])) / alpha,
          (top[2] * top[3] + bottom[2] * bottom[3] * (1 - top[3])) / alpha,
          alpha,
        ];
      };

      const resolveOpaqueBg = (el: HTMLElement): string => {
        const layers: Array<[number, number, number, number]> = [];
        let cur: HTMLElement | null = el;
        while (cur) {
          const parsed = parseColor(getComputedStyle(cur).backgroundColor);
          if (parsed && parsed[3] > 0) {
            layers.push(parsed);
            if (parsed[3] >= 0.999) break;
          }
          cur = cur.parentElement;
        }
        const docBg = parseColor(getComputedStyle(document.documentElement).backgroundColor) ?? [
          255, 255, 255, 1,
        ];
        let acc: [number, number, number, number] = [docBg[0], docBg[1], docBg[2], 1];
        for (let i = layers.length - 1; i >= 0; i -= 1) {
          acc = composite(layers[i], acc);
        }
        return `rgb(${Math.round(acc[0])}, ${Math.round(acc[1])}, ${Math.round(acc[2])})`;
      };

      const hasDirectText = (el: HTMLElement): string => {
        let text = '';
        for (const node of Array.from(el.childNodes)) {
          if (node.nodeType === Node.TEXT_NODE) {
            text += node.textContent ?? '';
          }
        }
        return text.trim();
      };

      const seen = new Set<HTMLElement>();
      const collected: Array<{ selector: string; text: string; fg: string; bg: string }> = [];

      for (const sel of targetSelectors) {
        const matches = Array.from(root.querySelectorAll<HTMLElement>(sel));
        for (const match of matches) {
          const candidates = [match, ...Array.from(match.querySelectorAll<HTMLElement>('span, p, label'))];
          for (const el of candidates) {
            if (seen.has(el)) continue;
            seen.add(el);
            if (el.closest('[aria-hidden="true"], [inert], :disabled, [aria-disabled="true"]')) {
              continue;
            }
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) < 0.95) {
              continue;
            }
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const text = hasDirectText(el);
            if (!text) continue;

            collected.push({
              selector: sel,
              text: text.slice(0, 60),
              fg: style.color,
              bg: resolveOpaqueBg(el),
            });
          }
        }
      }

      return collected;
    },
    { rootSel: rootSelector, targetSelectors: [...selectors] }
  );

  if (rawSamples.length === 0) {
    throw new Error(`assertWcagContrast found 0 visible text elements under "${rootSelector}".`);
  }

  const samples: ContrastSample[] = rawSamples.map((sample) => ({
    ...sample,
    ratio: computeContrastRatio(sample.fg, sample.bg),
  }));

  const failing = samples.filter((s) => s.ratio < minRatio);
  if (failing.length > 0) {
    const report = failing
      .slice(0, 12)
      .map(
        (s) =>
          `  - "${s.text}" (${s.selector}): ratio=${s.ratio.toFixed(2)}:1 < ${minRatio.toFixed(1)}:1 (fg=${s.fg}, bg=${s.bg})`
      )
      .join('\n');
    throw new Error(`WCAG contrast check failed (${failing.length}/${samples.length} samples below ${minRatio}:1):\n${report}`);
  }

  return samples;
}

const FORBIDDEN_LIGHT_GOLD_RGBS: ReadonlyArray<readonly [number, number, number]> = [
  [222, 183, 108],
  [212, 161, 60],
  [217, 142, 4],
];

export async function assertNoGoldTextOnLight(
  page: Page,
  rootSelector = '#root'
): Promise<void> {
  const result = await page.evaluate(
    ({ rootSel, forbiddenGold }) => {
      const theme = document.documentElement.getAttribute('data-theme');
      if (theme !== 'light') {
        throw new Error(`assertNoGoldTextOnLight must run in light mode, got data-theme="${String(theme)}"`);
      }
      const root = document.querySelector<HTMLElement>(rootSel);
      if (!root) {
        throw new Error(`assertNoGoldTextOnLight root "${rootSel}" not found.`);
      }

      const offenders: Array<{ tag: string; text: string; color: string }> = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node: Node | null = walker.nextNode();
      while (node) {
        const text = (node.textContent ?? '').trim();
        const el = node.parentElement;
        if (
          text.length > 0 &&
          el &&
          !el.closest('svg, [aria-hidden="true"], [inert]')
        ) {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          if (style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0) {
            const match = style.color.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i);
            if (match) {
              const r = Math.round(Number.parseFloat(match[1]));
              const g = Math.round(Number.parseFloat(match[2]));
              const b = Math.round(Number.parseFloat(match[3]));
              const isGold = forbiddenGold.some(
                ([gr, gg, gb]) => Math.abs(r - gr) <= 2 && Math.abs(g - gg) <= 2 && Math.abs(b - gb) <= 2
              );
              if (isGold) {
                offenders.push({ tag: el.tagName.toLowerCase(), text: text.slice(0, 60), color: style.color });
              }
            }
          }
        }
        node = walker.nextNode();
      }
      return offenders;
    },
    { rootSel: rootSelector, forbiddenGold: FORBIDDEN_LIGHT_GOLD_RGBS }
  );

  if (result.length > 0) {
    const details = result.map((o) => `  - <${o.tag}> "${o.text}" color=${o.color}`).join('\n');
    throw new Error(`Gold text rendered on light surface (${result.length} violation(s)):\n${details}`);
  }
}

export interface StartedDemoPreviewServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

export async function startDemoPreviewServer(): Promise<StartedDemoPreviewServer> {
  const repoRoot = getPackageRootDir();
  const demoIndexPath = path.join(repoRoot, 'dist', 'demo', 'index.html');
  if (!fs.existsSync(demoIndexPath)) {
    throw new Error(`Built demo bundle not found at ${demoIndexPath}. Run "npm run build:demo" first.`);
  }

  const server = await preview({
    mode: 'demo',
    configFile: path.join(repoRoot, 'vite.config.ts'),
    logLevel: 'silent',
    preview: {
      host: '127.0.0.1',
      port: 0,
      open: false,
    },
  });

  const address = server.httpServer.address();
  if (!address || typeof address === 'string') {
    await server.close();
    throw new Error('Failed to resolve ephemeral port for Vite demo preview server.');
  }

  let closed = false;
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    async close() {
      if (closed) return;
      closed = true;
      await server.close();
    },
  };
}
