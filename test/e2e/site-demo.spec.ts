import path from 'node:path';
import { expect, test, type Frame, type Page } from '@playwright/test';
import { compareDemoDirectories } from '../../scripts/sync-demo.mjs';
import { getPackageRootDir } from '../../src/server/paths.js';
import { runProcess, stopBuildProcesses } from '../helpers/buildProcesses.js';
import {
  buildSiteEnv,
  HAS_SITE_WORKTREE,
  SITE_ROOT,
  SITE_VITE_BIN,
  startSitePreview,
  type PreviewHandle,
} from '../helpers/sitePreview.js';
import { createTempHomeDir, removeTempDir } from '../helpers/serverTestEnv.js';
import { attachPageErrorGuards, type PageErrorGuard } from './helpers.js';

const REPO_ROOT = getPackageRootDir();
const SYNC_DEMO_SCRIPT = path.join(REPO_ROOT, 'scripts', 'sync-demo.mjs');
const DEMO_IFRAME_SELECTOR = 'iframe[title="Tsubasa~ Cloud interactive demo"]';
const SITE_THEME_STORAGE_KEY = 'tsubasa-site-theme';
const DEMO_THEME_STORAGE_KEY = 'tsubasa-demo-theme-choice';
const EMBEDDED_THEME_STORAGE_KEY = 'tsubasa-demo-embedded-theme';

interface ReadyMessageRecord {
  origin: string;
  sameOrigin: boolean;
  sourceMatchesIframe: boolean;
  at: number;
}

interface FallbackTimerRecord {
  fired: boolean;
}

interface DemoReadyProbeState {
  readyMessages: ReadyMessageRecord[];
  fallbackTimers: FallbackTimerRecord[];
  iframeLoadAt: number | null;
  coverSeenAt: number | null;
  coverRemovedAt: number | null;
}

interface DemoFallbackProbeState {
  readyCount: number;
  readyReceivedAt: number | null;
  blockedReadyCount: number;
  iframeLoadAt: number | null;
  coverSeenAt: number | null;
  coverRemovedAt: number | null;
}

interface ThemeSyncMessageRecord {
  theme: string;
  sameOrigin: boolean;
  sourceIsParent: boolean;
  coverPresentOnSync?: boolean;
}

interface ThemeButtonProbeWindow extends Window {
  __themeButtonCaptureRotations?: number[];
}

interface InstrumentedHostWindow extends Window {
  __tsubasaSiteReadyProbe?: DemoReadyProbeState;
  __tsubasaSiteFallbackProbe?: DemoFallbackProbeState;
}

interface InstrumentedDemoWindow extends Window {
  __tsubasaThemeSyncMessages?: ThemeSyncMessageRecord[];
}

let tempOutDir: string | null = null;
let previewServer: PreviewHandle | null = null;

function requirePreviewOrigin(): string {
  if (!previewServer) {
    throw new Error('Site preview server was not initialized.');
  }
  return previewServer.origin;
}

function requireTempOutDir(): string {
  if (!tempOutDir) {
    throw new Error('Isolated site outDir was not initialized.');
  }
  return tempOutDir;
}

async function getDemoFrame(page: Page): Promise<Frame> {
  const iframeHandle = await page.locator(DEMO_IFRAME_SELECTOR).elementHandle();
  expect(iframeHandle).not.toBeNull();
  const frame = await iframeHandle!.contentFrame();
  expect(frame).not.toBeNull();
  return frame!;
}

async function waitForEmbeddedDemoReady(page: Page, guard: PageErrorGuard): Promise<Frame> {
  await guard.race(expect(page.locator('[data-demo-cover]')).toHaveCount(0));
  const frame = await getDemoFrame(page);
  await guard.race(
    frame.waitForFunction(() => {
      const grids = Array.from(document.querySelectorAll<HTMLElement>('[role="grid"]'));
      const activeGrid = grids.find(
        (el) => !el.closest('[inert]') && el.getBoundingClientRect().width > 0
      );
      return Boolean(activeGrid && activeGrid.getAttribute('aria-busy') !== 'true');
    })
  );
  return frame;
}

async function installDemoFallbackProbe(page: Page, blockReady: boolean): Promise<void> {
  await page.addInitScript(
    ({ iframeSelector, siteKey, demoKey, embeddedKey, shouldBlockReady }) => {
      if (window.self !== window.top) return;

      localStorage.setItem(siteKey, 'light');
      localStorage.setItem(demoKey, 'light');
      localStorage.removeItem(embeddedKey);

      const state: DemoFallbackProbeState = {
        readyCount: 0,
        readyReceivedAt: null,
        blockedReadyCount: 0,
        iframeLoadAt: null,
        coverSeenAt: null,
        coverRemovedAt: null,
      };
      (window as InstrumentedHostWindow).__tsubasaSiteFallbackProbe = state;

      window.addEventListener(
        'message',
        (event: MessageEvent) => {
          if (event.origin !== window.location.origin) return;
          const iframe = document.querySelector<HTMLIFrameElement>(iframeSelector);
          if (!iframe || event.source !== iframe.contentWindow) return;
          const data = event.data as { type?: unknown } | null;
          if (!data || data.type !== 'tsubasa:demo-ready') return;

          if (shouldBlockReady) {
            state.blockedReadyCount += 1;
            event.stopImmediatePropagation();
            return;
          }
          state.readyCount += 1;
          if (state.readyReceivedAt === null) {
            state.readyReceivedAt = performance.now();
          }
        },
        true
      );

      let iframeBound = false;
      let sawCover = false;
      const inspectDom = () => {
        if (!iframeBound) {
          const iframe = document.querySelector<HTMLIFrameElement>(iframeSelector);
          if (iframe) {
            iframeBound = true;
            iframe.addEventListener(
              'load',
              () => {
                state.iframeLoadAt = performance.now();
              },
              { once: true }
            );
          }
        }
        const cover = document.querySelector('[data-demo-cover]');
        if (cover) {
          if (!sawCover) {
            sawCover = true;
            state.coverSeenAt = performance.now();
          }
        } else if (sawCover && state.coverRemovedAt === null) {
          state.coverRemovedAt = performance.now();
        }
      };

      const observer = new MutationObserver(inspectDom);
      observer.observe(document, { childList: true, subtree: true });
    },
    {
      iframeSelector: DEMO_IFRAME_SELECTOR,
      siteKey: SITE_THEME_STORAGE_KEY,
      demoKey: DEMO_THEME_STORAGE_KEY,
      embeddedKey: EMBEDDED_THEME_STORAGE_KEY,
      shouldBlockReady: blockReady,
    }
  );
}

async function expectThemeToggleRest(page: Page, theme: 'light' | 'dark') {
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await expect.poll(() => page.evaluate(() => {
    const button = document.querySelector<HTMLButtonElement>('[data-site-theme-toggle]');
    const header = document.querySelector('header');
    if (!button || !header) throw new Error('Missing site theme controls');
    const style = getComputedStyle(button);
    const matrix = new DOMMatrixReadOnly(style.transform === 'none' ? undefined : style.transform);
    return !document.documentElement.matches('.theme-transitioning, .theme-sync-transitioning') &&
      document.activeElement !== button && !button.hasAttribute('data-mouse-hover') &&
      !button.hasAttribute('data-pressed') && Math.abs(matrix.a - 1) < 0.001 &&
      Math.abs(matrix.b) < 0.001 && Math.abs(matrix.c) < 0.001 &&
      Math.abs(matrix.d - 1) < 0.001 && style.backgroundColor === getComputedStyle(header).backgroundColor;
  })).toBe(true);
}

async function clickThemeThen(page: Page, action: 'repeat' | 'blur' | 'pointercancel' | 'hide') {
  const pending = await page.evaluate(({ action, storageKey }) => {
    const button = document.querySelector<HTMLButtonElement>('[data-site-theme-toggle]');
    if (!button) throw new Error('Missing theme toggle');
    const box = button.getBoundingClientRect();
    const pointer = {
      bubbles: true, pointerType: 'mouse', pointerId: 1, isPrimary: true,
      clientX: box.x + box.width / 2, clientY: box.y + box.height / 2,
    };
    const click = () => {
      button.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
      button.dispatchEvent(new PointerEvent('pointerup', pointer));
      button.dispatchEvent(new PointerEvent('click', { ...pointer, detail: 1 }));
    };
    click();
    const state = { visibility: document.visibilityState, storedTheme: localStorage.getItem(storageKey) };
    if (action === 'repeat') {
      click();
    } else if (action === 'blur') {
      window.dispatchEvent(new Event('blur'));
    } else if (action === 'pointercancel') {
      button.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
      button.dispatchEvent(new PointerEvent('pointercancel', pointer));
    } else {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      try {
        document.dispatchEvent(new Event('visibilitychange'));
      } finally {
        Reflect.deleteProperty(document, 'visibilityState');
        document.dispatchEvent(new Event('visibilitychange'));
      }
    }
    return state;
  }, { action, storageKey: SITE_THEME_STORAGE_KEY });
  expect(pending).toEqual({ visibility: 'visible', storedTheme: 'light' });
}

test.describe('S5-6: Site preview and synced demo iframe smoke', () => {
  test.skip(!HAS_SITE_WORKTREE, 'site/ worktree is absent in this checkout');

  test.beforeAll(async () => {
    const outDir = createTempHomeDir('tsubasa-site-e2e-');
    tempOutDir = outDir;

    const buildRes = await runProcess(
      process.execPath,
      [SITE_VITE_BIN, 'build', '--outDir', outDir, '--emptyOutDir'],
      {
        cwd: SITE_ROOT,
        env: buildSiteEnv(),
        timeoutMs: 90_000,
      }
    );
    expect(
      buildRes.exitCode,
      `site build failed:\n${buildRes.stdout}\n${buildRes.stderr}`
    ).toBe(0);

    previewServer = await startSitePreview(outDir);
  });

  test.afterAll(async () => {
    try {
      if (previewServer) {
        const handle = previewServer;
        previewServer = null;
        await handle.close();
      }
    } finally {
      try {
        await stopBuildProcesses();
      } finally {
        if (tempOutDir) {
          const dir = tempOutDir;
          tempOutDir = null;
          await removeTempDir(dir);
        }
      }
    }
  });

  test('site theme mouse activation returns to rest and permits fresh hover', async ({ page }) => {
    const guard = attachPageErrorGuards(page);
    try {
      await page.addInitScript(() => localStorage.setItem('tsubasa-site-theme', 'light'));
      await guard.race(page.goto(`${requirePreviewOrigin()}/data-policy`));
      const button = page.locator('[data-site-theme-toggle]');
      await page.evaluate(() => {
        const probe = window as ThemeButtonProbeWindow;
        probe.__themeButtonCaptureRotations = [];
        new MutationObserver((records) => {
          if (!records.some((record) => record.attributeName === 'class') ||
              !document.documentElement.classList.contains('theme-transitioning')) return;
          const toggle = document.querySelector('[data-site-theme-toggle]');
          if (!toggle) throw new Error('Missing theme toggle during transition');
          probe.__themeButtonCaptureRotations!.push(
            new DOMMatrixReadOnly(getComputedStyle(toggle).transform).b);
        }).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
      });
      for (const theme of ['dark', 'light'] as const) {
        const box = await button.boundingBox();
        if (!box) throw new Error('Theme toggle has no bounds');
        const x = Math.round(box.x + box.width / 2);
        const y = Math.round(box.y + box.height / 2);
        await page.mouse.move(x, y);
        await expect.poll(() => button.evaluate((el) =>
          Math.abs(new DOMMatrixReadOnly(getComputedStyle(el).transform).b) > 0.2)).toBe(true);
        await page.mouse.down();
        await expect(button).toHaveAttribute('data-mouse-hover', '');
        await expect(button).toHaveAttribute('data-pressed', '');
        await page.mouse.up();
        await expectThemeToggleRest(page, theme);
        if (theme === 'dark') {
          await page.mouse.move(0, 0);
          await page.mouse.move(x, y);
        } else {
          await page.mouse.move(x, y);
          await expect(button).not.toHaveAttribute('data-mouse-hover');
          await page.mouse.move(x + 3, y);
        }
        await expect(button).toHaveAttribute('data-mouse-hover', '');
        await page.mouse.move(0, 0);
        await expect(button).not.toHaveAttribute('data-mouse-hover');
      }
      const captures = await page.evaluate(() =>
        (window as ThemeButtonProbeWindow).__themeButtonCaptureRotations);
      expect(captures).toBeDefined();
      expect(captures!.length).toBeGreaterThanOrEqual(2);
      for (const rotation of captures!) expect(Math.abs(rotation)).toBeLessThan(0.01);
      guard.assertNoErrors();
    } finally {
      guard.dispose();
    }
  });

  for (const width of [320, 390]) {
    test(`site touch themes and layout work at ${width}px on both pages`, async ({ browser }) => {
      const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch: true, isMobile: true });
      try {
        await context.addInitScript(() => localStorage.setItem('tsubasa-site-theme', 'light'));
        const page = await context.newPage();
        const guard = attachPageErrorGuards(page);
        try {
          for (const route of ['/', '/data-policy']) {
            await guard.race(page.goto(`${requirePreviewOrigin()}${route}`));
            const button = page.locator('[data-site-theme-toggle]');
            for (const theme of ['dark', 'light'] as const) {
              await button.tap();
              await expectThemeToggleRest(page, theme);
            }
            const layout = await page.evaluate(() => {
              const toggle = document.querySelector('[data-site-theme-toggle]');
              const nav = document.querySelector('header nav');
              const footer = document.querySelector('footer a');
              if (!toggle || !nav || !footer) throw new Error('Missing site layout controls');
              const t = toggle.getBoundingClientRect();
              const n = nav.getBoundingClientRect();
              return {
                coarse: matchMedia('(pointer: coarse)').matches,
                overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                toggleHeight: t.height,
                toggleWidth: t.width,
                navHeights: Array.from(nav.querySelectorAll('a'), (link) => link.getBoundingClientRect().height),
                footerHeight: footer.getBoundingClientRect().height,
                overlap: t.right > n.left || n.right > document.documentElement.clientWidth,
              };
            });
            expect(layout).toMatchObject({ coarse: true, overflow: false, overlap: false });
            expect(layout.toggleHeight).toBeGreaterThanOrEqual(44);
            expect(layout.toggleWidth).toBeGreaterThanOrEqual(44);
            expect(layout.navHeights).toHaveLength(2);
            for (const height of layout.navHeights) expect(height).toBeGreaterThanOrEqual(44);
            expect(layout.footerHeight).toBeGreaterThanOrEqual(44);
          }
          guard.assertNoErrors();
        } finally {
          guard.dispose();
        }
      } finally {
        await context.close();
      }
    });
  }

  test('site keyboard theme activation retains visible focus with and without reduced motion', async ({ page }) => {
    const guard = attachPageErrorGuards(page);
    try {
      await page.addInitScript(() => localStorage.setItem('tsubasa-site-theme', 'light'));
      for (const reducedMotion of ['no-preference', 'reduce'] as const) {
        await page.emulateMedia({ reducedMotion });
        await guard.race(page.goto(`${requirePreviewOrigin()}/data-policy`));
        await page.keyboard.press('Tab');
        const button = page.locator('[data-site-theme-toggle]');
        await expect(button).toBeFocused();
        for (const [key, theme] of [['Enter', 'dark'], ['Space', 'light']]) {
          await page.keyboard.press(key);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await expect(button).toBeFocused();
          await expect.poll(() => button.evaluate((el) => el.matches(':focus-visible') &&
            getComputedStyle(el).outlineStyle === 'solid' && getComputedStyle(el).outlineWidth === '2px')).toBe(true);
          await expect(button).not.toHaveAttribute('data-mouse-hover');
          await expect(button).not.toHaveAttribute('data-pressed');
        }
      }
      await page.mouse.move(0, 0);
      await page.locator('[data-site-theme-toggle]').click();
      await expectThemeToggleRest(page, 'dark');
      guard.assertNoErrors();
    } finally {
      guard.dispose();
    }
  });

  for (const action of ['repeat', 'blur', 'pointercancel', 'hide'] as const) {
    test(`site theme handles ${action} during pending pointer activation`, async ({ page }) => {
      const guard = attachPageErrorGuards(page);
      try {
        await page.addInitScript(() => localStorage.setItem('tsubasa-site-theme', 'light'));
        await guard.race(page.goto(`${requirePreviewOrigin()}/data-policy`));
        const button = page.locator('[data-site-theme-toggle]');
        if (action === 'hide') await page.clock.install();
        else await button.hover();

        if (action === 'blur' || action === 'pointercancel') {
          await button.dispatchEvent('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1 });
          await expect(button).toHaveAttribute('data-mouse-hover', '');
          await expect(button).toHaveAttribute('data-pressed', '');
          if (action === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
          else await button.dispatchEvent('pointercancel', { pointerType: 'mouse' });
          await expect(button).not.toHaveAttribute('data-mouse-hover');
          await expect(button).not.toHaveAttribute('data-pressed');
          await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
        }

        await clickThemeThen(page, action);
        if (action === 'hide') {
          await page.clock.runFor(500);
          expect(await page.evaluate((key) => ({
            visibility: document.visibilityState, storedTheme: localStorage.getItem(key),
          }), SITE_THEME_STORAGE_KEY)).toEqual({ visibility: 'visible', storedTheme: 'light' });
          await expectThemeToggleRest(page, 'light');
        } else {
          await expectThemeToggleRest(page, 'dark');
          if (action === 'repeat') {
            await button.click();
            await expectThemeToggleRest(page, 'light');
          }
        }
        guard.assertNoErrors();
      } finally {
        guard.dispose();
      }
    });
  }

  test('passes sync-demo check and preserves demo bundle parity in isolated site build', async () => {
    const cliCheck = await runProcess(process.execPath, [SYNC_DEMO_SCRIPT, '--check'], {
      cwd: REPO_ROOT,
      timeoutMs: 30_000,
    });
    expect(
      cliCheck.exitCode,
      `sync-demo --check failed:\n${cliCheck.stdout}\n${cliCheck.stderr}`
    ).toBe(0);

    const builtParity = compareDemoDirectories(
      path.join(SITE_ROOT, 'public', 'demo'),
      path.join(requireTempOutDir(), 'demo')
    );
    expect(builtParity.ok, builtParity.errors.join('; ')).toBe(true);
  });

  for (const [theme, background] of [
    ['light', 'rgb(247, 250, 245)'],
    ['dark', 'rgb(18, 33, 29)'],
  ] as const) {
    test(`paints the ${theme} demo surface before the iframe responds`, async ({ page }) => {
      const guard = attachPageErrorGuards(page);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      try {
        await page.addInitScript(({ siteKey, demoKey, theme }) => {
          if (window.self !== window.top) return;
          localStorage.setItem(siteKey, theme === 'light' ? 'dark' : 'light');
          localStorage.setItem(demoKey, theme);
        }, { siteKey: SITE_THEME_STORAGE_KEY, demoKey: DEMO_THEME_STORAGE_KEY, theme });
        await page.route('**/demo/index.html', async (route) => {
          await pending;
          await route.continue();
        });
        await guard.race(page.goto(`${requirePreviewOrigin()}/`, { waitUntil: 'domcontentloaded' }));
        for (const selector of ['[data-demo-window]', DEMO_IFRAME_SELECTOR, '[data-demo-cover]']) {
          await guard.race(expect(page.locator(selector)).toHaveCSS('background-color', background));
        }
        release();
        await waitForEmbeddedDemoReady(page, guard);
        guard.assertNoErrors();
      } finally {
        release();
        guard.dispose();
      }
    });
  }

  test('unmounts [data-demo-cover] via same-origin tsubasa:demo-ready before 250ms fallback and renders live demo workspace', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
    });
    try {
      const page = await context.newPage();
      const guard = attachPageErrorGuards(page);
      try {
        await page.addInitScript((iframeSelector: string) => {
          if (window.self !== window.top) return;

          const state: DemoReadyProbeState = {
            readyMessages: [],
            fallbackTimers: [],
            iframeLoadAt: null,
            coverSeenAt: null,
            coverRemovedAt: null,
          };
          (window as InstrumentedHostWindow).__tsubasaSiteReadyProbe = state;

          const nativeSetTimeout = window.setTimeout.bind(window);

          window.setTimeout = ((
            handler: TimerHandler,
            timeout?: number,
            ...args: unknown[]
          ): number => {
            if (timeout === 250 && typeof handler === 'function') {
              const entry: FallbackTimerRecord = { fired: false };
              const timerId = nativeSetTimeout(() => {
                entry.fired = true;
                handler(...args);
              }, timeout);
              state.fallbackTimers.push(entry);
              return timerId;
            }
            return nativeSetTimeout(handler, timeout, ...args);
          }) as typeof window.setTimeout;

          window.addEventListener('message', (event: MessageEvent) => {
            const data = event.data as { type?: unknown } | null;
            if (!data || data.type !== 'tsubasa:demo-ready') return;
            const iframe = document.querySelector<HTMLIFrameElement>(iframeSelector);
            state.readyMessages.push({
              origin: event.origin,
              sameOrigin: event.origin === window.location.origin,
              sourceMatchesIframe: Boolean(iframe && event.source === iframe.contentWindow),
              at: performance.now(),
            });
          });

          let iframeBound = false;
          let sawCover = false;
          const inspectDom = () => {
            if (!iframeBound) {
              const iframe = document.querySelector<HTMLIFrameElement>(iframeSelector);
              if (iframe) {
                iframeBound = true;
                iframe.addEventListener(
                  'load',
                  () => {
                    state.iframeLoadAt = performance.now();
                  },
                  { once: true }
                );
              }
            }
            const cover = document.querySelector('[data-demo-cover]');
            if (cover) {
              if (!sawCover) {
                sawCover = true;
                state.coverSeenAt = performance.now();
              }
            } else if (sawCover && state.coverRemovedAt === null) {
              state.coverRemovedAt = performance.now();
            }
          };

          const observer = new MutationObserver(inspectDom);
          observer.observe(document, { childList: true, subtree: true });
        }, DEMO_IFRAME_SELECTOR);

        await guard.race(page.goto(`${requirePreviewOrigin()}/`, { waitUntil: 'load' }));
        const frame = await waitForEmbeddedDemoReady(page, guard);

        const activeGrid = frame.locator('[role="grid"]').first();
        await guard.race(expect(activeGrid).toBeVisible());
        await guard.race(expect(activeGrid).not.toHaveAttribute('aria-busy', 'true'));

        await guard.race(
          page.waitForFunction(() => {
            const probe = (window as InstrumentedHostWindow).__tsubasaSiteReadyProbe;
            return Boolean(
              probe &&
                probe.readyMessages.length > 0 &&
                probe.coverRemovedAt !== null &&
                probe.iframeLoadAt !== null
            );
          })
        );

        const probe = await page.evaluate(() => {
          const state = (window as InstrumentedHostWindow).__tsubasaSiteReadyProbe;
          if (!state) {
            throw new Error('Demo ready probe was not installed on host window.');
          }
          return state;
        });

        expect(probe.readyMessages[0].sameOrigin).toBe(true);
        expect(probe.readyMessages[0].sourceMatchesIframe).toBe(true);
        expect(probe.coverSeenAt).not.toBeNull();
        expect(
          probe.readyMessages[0].at,
          `Demo ready probe snapshot: ${JSON.stringify(probe)}`
        ).toBeLessThanOrEqual(probe.coverRemovedAt!);
        expect(
          probe.fallbackTimers.every((timer) => !timer.fired),
          `Demo ready probe snapshot: ${JSON.stringify(probe)}`
        ).toBe(true);
        expect(
          probe.coverRemovedAt! - probe.iframeLoadAt!,
          `Demo ready probe snapshot: ${JSON.stringify(probe)}`
        ).toBeLessThan(250);

        guard.assertNoErrors();
      } finally {
        guard.dispose();
      }
    } finally {
      await context.close();
    }
  });

  test('unmounts [data-demo-cover] via READY_FALLBACK_MS when tsubasa:demo-ready never arrives', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
    });
    try {
      const page = await context.newPage();
      const guard = attachPageErrorGuards(page);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await installDemoFallbackProbe(page, true);
        await page.route('**/demo/index.html', async (route) => {
          await pending;
          await route.continue();
        });

        await guard.race(page.goto(`${requirePreviewOrigin()}/`, { waitUntil: 'domcontentloaded' }));
        await guard.race(expect(page.locator('[data-demo-cover]')).toHaveCount(1));

        release();
        const frame = await waitForEmbeddedDemoReady(page, guard);
        await guard.race(expect(frame.locator('[role="grid"]').first()).toBeVisible());

        await guard.race(
          page.waitForFunction(() => {
            const probe = (window as InstrumentedHostWindow).__tsubasaSiteFallbackProbe;
            return Boolean(
              probe &&
                probe.blockedReadyCount >= 1 &&
                probe.iframeLoadAt !== null &&
                probe.coverRemovedAt !== null
            );
          })
        );

        const probe = await page.evaluate(() => {
          const state = (window as InstrumentedHostWindow).__tsubasaSiteFallbackProbe;
          if (!state) {
            throw new Error('Demo fallback probe was not installed on host window.');
          }
          return state;
        });

        expect(probe.blockedReadyCount).toBeGreaterThanOrEqual(1);
        expect(probe.coverSeenAt).not.toBeNull();
        expect(
          probe.coverRemovedAt! - probe.iframeLoadAt!,
          `Demo fallback probe snapshot: ${JSON.stringify(probe)}`
        ).toBeGreaterThanOrEqual(200);

        guard.assertNoErrors();
      } finally {
        release();
        guard.dispose();
      }
    } finally {
      await context.close();
    }
  });

  test('unmounts [data-demo-cover] via READY_FALLBACK_MS when queued tsubasa:site-theme-sync receives no ack', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
    });
    try {
      const page = await context.newPage();
      const guard = attachPageErrorGuards(page);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      try {
        await installDemoFallbackProbe(page, false);
        const noAckDemoHtml = [
          '<!doctype html>',
          '<html lang="en"><body><main>No-ack demo iframe</main><script>',
          'window.__tsubasaThemeSyncMessages = [];',
          'window.addEventListener("message", (event) => {',
          '  const data = event.data;',
          '  if (!data || data.type !== "tsubasa:site-theme-sync" || typeof data.theme !== "string") return;',
          '  window.__tsubasaThemeSyncMessages.push({',
          '    theme: data.theme,',
          '    sameOrigin: event.origin === window.location.origin,',
          '    sourceIsParent: event.source === window.parent,',
          '    coverPresentOnSync: Boolean(window.parent.document.querySelector("[data-demo-cover]")),',
          '  });',
          '});',
          'window.parent.postMessage({ type: "tsubasa:demo-ready" }, window.location.origin);',
          '</script></body></html>',
        ].join('');
        await page.route('**/demo/index.html', async (route) => {
          await pending;
          await route.fulfill({
            status: 200,
            contentType: 'text/html; charset=utf-8',
            body: noAckDemoHtml,
          });
        });

        await guard.race(page.goto(`${requirePreviewOrigin()}/`, { waitUntil: 'domcontentloaded' }));
        await guard.race(expect(page.locator('[data-demo-cover]')).toHaveCount(1));
        await guard.race(expect(page.locator('[data-demo-window]')).toHaveAttribute('data-demo-theme', 'light'));

        await page.getByRole('button', { name: 'Switch to dark theme' }).click();
        await guard.race(expect(page.locator('[data-demo-window]')).toHaveAttribute('data-demo-theme', 'dark'));
        await guard.race(expect(page.locator('[data-demo-cover]')).toHaveAttribute('data-demo-theme', 'dark'));
        await guard.race(expect(page.locator('[data-demo-cover]')).toHaveCount(1));

        release();
        await guard.race(expect(page.locator('[data-demo-cover]')).toHaveCount(0));
        const frame = await getDemoFrame(page);
        await guard.race(expect(frame.getByText('No-ack demo iframe')).toBeVisible());

        await guard.race(
          page.waitForFunction(() => {
            const probe = (window as InstrumentedHostWindow).__tsubasaSiteFallbackProbe;
            return Boolean(
              probe &&
                probe.readyCount >= 1 &&
                probe.iframeLoadAt !== null &&
                probe.readyReceivedAt !== null &&
                probe.coverRemovedAt !== null
            );
          })
        );

        const probe = await page.evaluate(() => {
          const state = (window as InstrumentedHostWindow).__tsubasaSiteFallbackProbe;
          if (!state) {
            throw new Error('Demo fallback probe was not installed on host window.');
          }
          return state;
        });

        const syncMessages = await frame.evaluate(
          () => (window as InstrumentedDemoWindow).__tsubasaThemeSyncMessages ?? []
        );
        expect(syncMessages).toContainEqual({
          theme: 'dark',
          sameOrigin: true,
          sourceIsParent: true,
          coverPresentOnSync: true,
        });

        const fallbackArmedAt = Math.min(probe.iframeLoadAt!, probe.readyReceivedAt!);
        expect(probe.readyCount).toBeGreaterThanOrEqual(1);
        expect(probe.coverSeenAt).not.toBeNull();
        expect(
          probe.coverRemovedAt! - fallbackArmedAt,
          `Demo fallback probe snapshot: ${JSON.stringify(probe)}`
        ).toBeGreaterThanOrEqual(200);

        guard.assertNoErrors();
      } finally {
        release();
        guard.dispose();
      }
    } finally {
      await context.close();
    }
  });

  test('visiting Home forwards the Data Policy theme to existing and new demo tabs', async ({ page, context }) => {
    const origin = requirePreviewOrigin();
    const demo = await context.newPage();
    const policy = await context.newPage();
    const guards = [page, demo, policy].map((tab) => attachPageErrorGuards(tab));
    try {
      await demo.goto(`${origin}/demo/index.html`);
      await demo.getByRole('button', { name: 'Light mode' }).click();
      await page.goto(`${origin}/data-policy`);
      await page.getByRole('button', { name: 'Switch to dark theme' }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await demo.reload();
      await expect(demo.getByRole('button', { name: 'Light mode' })).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await page.getByRole('link', { name: 'Home', exact: true }).click();
      const frame = await waitForEmbeddedDemoReady(page, guards[0]);
      const shell = frame.locator('#root > [data-theme]');
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(shell).toHaveAttribute('data-theme', 'dark');
      await expect(demo.locator('html')).toHaveAttribute('data-theme', 'dark');
      const [popup] = await Promise.all([
        context.waitForEvent('page'),
        frame.getByRole('link', { name: 'Open full demo in new tab' }).click(),
      ]);
      guards.push(attachPageErrorGuards(popup));
      await expect(popup.getByRole('button', { name: 'Dark mode' })).toHaveAttribute('aria-pressed', 'true');

      await policy.goto(`${origin}/data-policy`);
      for (const [theme, previous] of [['light', 'dark'], ['dark', 'light']]) {
        await policy.getByRole('button', { name: `Switch to ${theme} theme` }).click();
        await expect(shell).toHaveAttribute('data-theme', theme);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        await expect(demo.locator('html')).toHaveAttribute('data-theme', previous);
        await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
        await expect(demo.locator('html')).toHaveAttribute('data-theme', theme);
      }
      await page.getByRole('button', { name: 'Switch to light theme' }).click();
      await expect(shell).toHaveAttribute('data-theme', 'light');
      await expect(demo.locator('html')).toHaveAttribute('data-theme', 'light');
      await page.getByRole('button', { name: 'Switch to dark theme' }).click();
      await expect(demo.locator('html')).toHaveAttribute('data-theme', 'dark');
      await popup.getByRole('button', { name: 'Light mode' }).click();
      await expect(shell).toHaveAttribute('data-theme', 'light');
      await expect(policy.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      for (const guard of guards) guard.assertNoErrors();
    } finally {
      for (const guard of guards) guard.dispose();
    }
  });

  test('syncs dark and light themes from the host to the demo iframe', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
    });
    try {
      const page = await context.newPage();
      const guard = attachPageErrorGuards(page);
      try {
        await page.addInitScript(() => {
          if (window.self === window.top) return;

          const messages: ThemeSyncMessageRecord[] = [];
          (window as InstrumentedDemoWindow).__tsubasaThemeSyncMessages = messages;

          window.addEventListener('message', (event: MessageEvent) => {
            const data = event.data as { type?: unknown; theme?: unknown } | null;
            if (!data || data.type !== 'tsubasa:site-theme-sync') return;
            if (typeof data.theme !== 'string') return;
            messages.push({
              theme: data.theme,
              sameOrigin: event.origin === window.location.origin,
              sourceIsParent: event.source === window.parent,
            });
          });
        });

        await guard.race(page.goto(`${requirePreviewOrigin()}/`, { waitUntil: 'load' }));
        const frame = await waitForEmbeddedDemoReady(page, guard);

        await guard.race(expect(page.locator('html')).toHaveAttribute('data-theme', 'light'));

        const assertSyncedTheme = async (
          expectedTheme: 'light' | 'dark',
          expectedMessageCount: number
        ) => {
          await guard.race(expect(page.locator('html')).toHaveAttribute('data-theme', expectedTheme));
          await guard.race(
            expect(page.locator('[data-demo-window]')).toHaveAttribute(
              'data-demo-theme',
              expectedTheme
            )
          );

          const hostStoredTheme = await page.evaluate(
            (key: string) => localStorage.getItem(key),
            SITE_THEME_STORAGE_KEY
          );
          expect(hostStoredTheme).toBe(expectedTheme);

          await guard.race(
            frame.waitForFunction(
              ({ theme, minCount, storageKey }) => {
                const messages =
                  (window as InstrumentedDemoWindow).__tsubasaThemeSyncMessages ?? [];
                const htmlTheme = document.documentElement.getAttribute('data-theme');
                const rootTheme = document
                  .querySelector<HTMLElement>('#root > [data-theme]')
                  ?.getAttribute('data-theme');
                const storedTheme = localStorage.getItem(storageKey);
                return (
                  messages.length >= minCount &&
                  htmlTheme === theme &&
                  rootTheme === theme &&
                  storedTheme === theme
                );
              },
              {
                theme: expectedTheme,
                minCount: expectedMessageCount,
                storageKey: DEMO_THEME_STORAGE_KEY,
              }
            )
          );

          const messages = await frame.evaluate(
            () => (window as InstrumentedDemoWindow).__tsubasaThemeSyncMessages ?? []
          );
          expect(messages).toHaveLength(expectedMessageCount);
          const latestMessage = messages[expectedMessageCount - 1];
          expect(latestMessage.theme).toBe(expectedTheme);
          expect(latestMessage.sameOrigin).toBe(true);
          expect(latestMessage.sourceIsParent).toBe(true);
        };

        await page.getByRole('button', { name: 'Switch to dark theme' }).click();
        await assertSyncedTheme('dark', 1);

        await page.getByRole('button', { name: 'Switch to light theme' }).click();
        await assertSyncedTheme('light', 2);

        guard.assertNoErrors();
      } finally {
        guard.dispose();
      }
    } finally {
      await context.close();
    }
  });

  test('suppresses double-grain on [data-demo-window] while preserving single grain layer inside iframe', async ({
    browser,
  }) => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
    });
    try {
      const page = await context.newPage();
      const guard = attachPageErrorGuards(page);
      try {
        await guard.race(page.goto(`${requirePreviewOrigin()}/`, { waitUntil: 'load' }));
        const frame = await waitForEmbeddedDemoReady(page, guard);

        const hostMetrics = await page.evaluate(() => {
          const demoWindow = document.querySelector<HTMLElement>('[data-demo-window]');
          const grainOverlay = document.querySelector<HTMLElement>('.grain-overlay');
          const header = document.querySelector<HTMLElement>('header.grain-header');
          if (!demoWindow || !grainOverlay || !header) {
            throw new Error(
              `Missing expected grain elements (demoWindow=${Boolean(demoWindow)}, grainOverlay=${Boolean(grainOverlay)}, header=${Boolean(header)}).`
            );
          }

          const demoStyle = getComputedStyle(demoWindow);
          const demoAfterStyle = getComputedStyle(demoWindow, '::after');
          const grainStyle = getComputedStyle(grainOverlay);
          const headerStyle = getComputedStyle(header);

          return {
            demoPosition: demoStyle.position,
            demoIsolation: demoStyle.isolation,
            demoZIndex: demoStyle.zIndex,
            demoAfterContent: demoAfterStyle.content,
            demoAfterDisplay: demoAfterStyle.display,
            grainPointerEvents: grainStyle.pointerEvents,
            grainZIndex: grainStyle.zIndex,
            headerZIndex: headerStyle.zIndex,
          };
        });

        expect(hostMetrics.demoPosition).toBe('relative');
        expect(hostMetrics.demoIsolation).toBe('isolate');
        expect(hostMetrics.demoAfterContent).toBe('none');
        expect(hostMetrics.demoAfterDisplay).toBe('none');
        expect(hostMetrics.grainPointerEvents).toBe('none');
        expect(Number(hostMetrics.grainZIndex)).toBeLessThan(Number(hostMetrics.demoZIndex));
        expect(Number(hostMetrics.demoZIndex)).toBeLessThan(Number(hostMetrics.headerZIndex));

        const iframeGrain = await frame.evaluate(() => {
          const overlay = document.querySelector<HTMLElement>('.grain-overlay');
          if (!overlay) {
            throw new Error('Missing .grain-overlay inside demo iframe.');
          }
          const style = getComputedStyle(overlay);
          return {
            pointerEvents: style.pointerEvents,
            zIndex: style.zIndex,
          };
        });

        expect(iframeGrain.pointerEvents).toBe('none');
        expect(iframeGrain.zIndex).toBe('9999');

        guard.assertNoErrors();
      } finally {
        guard.dispose();
      }
    } finally {
      await context.close();
    }
  });

  test('collapses [data-demo-window] to 540px on mobile without overflow and serves /data-policy', async ({
    browser,
  }) => {
    const mobileContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      colorScheme: 'light',
    });
    try {
      const page = await mobileContext.newPage();
      const guard = attachPageErrorGuards(page);
      try {
        await guard.race(page.goto(`${requirePreviewOrigin()}/`, { waitUntil: 'load' }));
        await waitForEmbeddedDemoReady(page, guard);

        const mobileMetrics = await page.evaluate(() => {
          const demoWindow = document.querySelector<HTMLElement>('[data-demo-window]');
          if (!demoWindow) {
            throw new Error('Missing [data-demo-window] on mobile viewport.');
          }
          const rect = demoWindow.getBoundingClientRect();
          return {
            renderedHeight: Math.round(rect.height),
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
          };
        });

        expect(mobileMetrics.renderedHeight).toBe(540);
        expect(mobileMetrics.scrollWidth).toBeLessThanOrEqual(mobileMetrics.clientWidth);

        guard.assertNoErrors();
      } finally {
        guard.dispose();
      }
    } finally {
      await mobileContext.close();
    }

    const desktopContext = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
    });
    try {
      const page = await desktopContext.newPage();
      const guard = attachPageErrorGuards(page);
      try {
        const response = await guard.race(
          page.goto(`${requirePreviewOrigin()}/data-policy`, { waitUntil: 'load' })
        );
        expect(response).not.toBeNull();
        expect(response!.status()).toBe(200);
        await guard.race(expect(page.getByRole('heading', { name: /Data Policy/i })).toBeVisible());
        guard.assertNoErrors();
      } finally {
        guard.dispose();
      }
    } finally {
      await desktopContext.close();
    }
  });
});
