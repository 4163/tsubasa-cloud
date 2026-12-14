import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { expect, test, type Frame, type Page } from '@playwright/test';
import { terminateChildTree } from '../../scripts/package-win.mjs';
import { compareDemoDirectories, runSyncDemoCheck } from '../../scripts/sync-demo.mjs';
import { getPackageRootDir } from '../../src/server/paths.js';
import { createTempHomeDir, removeTempDir } from '../helpers/serverTestEnv.js';
import { attachPageErrorGuards, type PageErrorGuard } from './helpers.js';

const REPO_ROOT = getPackageRootDir();
const SITE_ROOT = path.join(REPO_ROOT, 'site');
const HAS_SITE_WORKTREE = fs.existsSync(path.join(SITE_ROOT, 'package.json'));
const SITE_VITE_BIN = fs.existsSync(path.join(SITE_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'))
  ? path.join(SITE_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
  : path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const SYNC_DEMO_SCRIPT = path.join(REPO_ROOT, 'scripts', 'sync-demo.mjs');
const DEMO_IFRAME_SELECTOR = 'iframe[title="Tsubasa~ Cloud interactive demo"]';
const SITE_THEME_STORAGE_KEY = 'tsubasa-site-theme';
const DEMO_THEME_STORAGE_KEY = 'tsubasa-demo-theme-choice';

interface CommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface PreviewServerHandle {
  origin: string;
  close(): Promise<void>;
}

interface ReadyMessageRecord {
  origin: string;
  sameOrigin: boolean;
  sourceMatchesIframe: boolean;
  at: number;
}

interface FallbackTimerRecord {
  id: number;
  scheduledAt: number;
  cleared: boolean;
  fired: boolean;
}

interface DemoReadyProbeState {
  readyMessages: ReadyMessageRecord[];
  fallbackTimers: FallbackTimerRecord[];
  iframeLoadAt: number | null;
  coverSeenAt: number | null;
  coverRemovedAt: number | null;
}

interface ThemeSyncMessageRecord {
  theme: string;
  sameOrigin: boolean;
  sourceIsParent: boolean;
}

interface InstrumentedHostWindow extends Window {
  __tsubasaSiteReadyProbe?: DemoReadyProbeState;
}

interface InstrumentedDemoWindow extends Window {
  __tsubasaThemeSyncMessages?: ThemeSyncMessageRecord[];
}

const activeChildren = new Set<ChildProcess>();
let tempOutDir: string | null = null;
let previewServer: PreviewServerHandle | null = null;

function trackChild(child: ChildProcess): ChildProcess {
  activeChildren.add(child);
  child.once('exit', () => {
    activeChildren.delete(child);
  });
  return child;
}

function buildSanitizedSiteEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^VITE_SITE_ORIGIN$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

function runProcess(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
  } = {}
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const child = trackChild(
    spawn(command, [...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  );

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  return new Promise<CommandResult>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('close', onClose);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateChildTree(child, { timeoutMs: 3_000 }).finally(() => {
        reject(
          new Error(
            `Command timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}\nstdout:\n${Buffer.concat(stdoutChunks).toString('utf8')}\nstderr:\n${Buffer.concat(stderrChunks).toString('utf8')}`
          )
        );
      });
    }, timeoutMs);

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    };

    child.once('error', onError);
    child.once('close', onClose);
  });
}

function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate free loopback port.')));
        return;
      }
      const { port } = addr;
      server.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
          return;
        }
        resolve(port);
      });
    });
  });
}

async function startSitePreview(outDir: string): Promise<PreviewServerHandle> {
  const port = await getFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = trackChild(
    spawn(
      process.execPath,
      [
        SITE_VITE_BIN,
        'preview',
        '--outDir',
        outDir,
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--strictPort',
      ],
      {
        cwd: SITE_ROOT,
        env: buildSanitizedSiteEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    )
  );

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer | string) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });

  const deadlineMs = Date.now() + 15_000;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        child.off('error', onError);
        child.off('exit', onExit);
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      const onError = (err: Error) => finish(err);
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        finish(
          new Error(
            `vite preview exited early (code=${code}, signal=${signal}).\nstdout:\n${Buffer.concat(stdoutChunks).toString('utf8')}\nstderr:\n${Buffer.concat(stderrChunks).toString('utf8')}`
          )
        );
      };

      child.once('error', onError);
      child.once('exit', onExit);

      const poll = async () => {
        while (!settled) {
          if (Date.now() >= deadlineMs) {
            finish(
              new Error(
                `Timed out waiting for vite preview on ${origin}/.\nstdout:\n${Buffer.concat(stdoutChunks).toString('utf8')}\nstderr:\n${Buffer.concat(stderrChunks).toString('utf8')}`
              )
            );
            return;
          }
          try {
            const res = await fetch(`${origin}/`, {
              redirect: 'manual',
              signal: AbortSignal.timeout(1_000),
            });
            await res.arrayBuffer();
            if (res.status >= 200 && res.status < 500) {
              finish();
              return;
            }
          } catch {
            await new Promise<void>((r) => setTimeout(r, 100));
            continue;
          }
          await new Promise<void>((r) => setTimeout(r, 100));
        }
      };

      void poll();
    });
  } catch (err) {
    await terminateChildTree(child, { timeoutMs: 3_000 });
    throw err;
  }

  return {
    origin,
    close: async () => {
      await terminateChildTree(child, { timeoutMs: 3_000 });
    },
  };
}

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
        env: buildSanitizedSiteEnv(),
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
      for (const child of Array.from(activeChildren)) {
        await terminateChildTree(child, { timeoutMs: 3_000 });
      }
    } finally {
      if (tempOutDir) {
        const dir = tempOutDir;
        tempOutDir = null;
        await removeTempDir(dir);
      }
    }
  });

  test('passes sync-demo check and preserves demo bundle parity in isolated site build', async () => {
    const syncCheck = runSyncDemoCheck();
    expect(syncCheck.ok, syncCheck.errors.join('; ')).toBe(true);
    expect(syncCheck.fileCount).toBeGreaterThan(0);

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
    expect(builtParity.fileCount).toBeGreaterThan(0);
  });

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
          const nativeClearTimeout = window.clearTimeout.bind(window);

          window.setTimeout = ((
            handler: TimerHandler,
            timeout?: number,
            ...args: unknown[]
          ): number => {
            if (timeout === 250 && typeof handler === 'function') {
              const entry: FallbackTimerRecord = {
                id: 0,
                scheduledAt: performance.now(),
                cleared: false,
                fired: false,
              };
              const timerId = nativeSetTimeout(() => {
                entry.fired = true;
                handler(...args);
              }, timeout);
              entry.id = timerId;
              state.fallbackTimers.push(entry);
              return timerId;
            }
            return nativeSetTimeout(handler, timeout, ...args);
          }) as typeof window.setTimeout;

          window.clearTimeout = ((id?: number) => {
            for (const entry of state.fallbackTimers) {
              if (entry.id === id) {
                entry.cleared = true;
              }
            }
            nativeClearTimeout(id);
          }) as typeof window.clearTimeout;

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

        expect(probe.readyMessages.length).toBeGreaterThanOrEqual(1);
        expect(probe.readyMessages[0].sameOrigin).toBe(true);
        expect(probe.readyMessages[0].sourceMatchesIframe).toBe(true);
        expect(probe.coverSeenAt).not.toBeNull();
        expect(probe.coverRemovedAt).not.toBeNull();
        expect(probe.iframeLoadAt).not.toBeNull();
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

  test('syncs theme toggles in both directions via tsubasa:site-theme-sync', async ({ browser }) => {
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

          const iframeSnapshot = await frame.evaluate((storageKey: string) => {
            const messages = (window as InstrumentedDemoWindow).__tsubasaThemeSyncMessages ?? [];
            const rootShell = document.querySelector<HTMLElement>('#root > [data-theme]');
            return {
              messages,
              htmlTheme: document.documentElement.getAttribute('data-theme'),
              rootTheme: rootShell?.getAttribute('data-theme') ?? null,
              storedTheme: localStorage.getItem(storageKey),
            };
          }, DEMO_THEME_STORAGE_KEY);

          expect(iframeSnapshot.messages.length).toBe(expectedMessageCount);
          const latestMessage = iframeSnapshot.messages[expectedMessageCount - 1];
          expect(latestMessage.theme).toBe(expectedTheme);
          expect(latestMessage.sameOrigin).toBe(true);
          expect(latestMessage.sourceIsParent).toBe(true);
          expect(iframeSnapshot.htmlTheme).toBe(expectedTheme);
          expect(iframeSnapshot.rootTheme).toBe(expectedTheme);
          expect(iframeSnapshot.storedTheme).toBe(expectedTheme);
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
            hasGrainMasked: demoWindow.classList.contains('grain-masked'),
            hasGrainMaskedNone: demoWindow.classList.contains('grain-masked-none'),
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

        expect(hostMetrics.hasGrainMasked).toBe(true);
        expect(hostMetrics.hasGrainMaskedNone).toBe(true);
        expect(hostMetrics.demoPosition).toBe('relative');
        expect(hostMetrics.demoIsolation).toBe('isolate');
        expect(hostMetrics.demoZIndex).toBe('10000');
        expect(hostMetrics.demoAfterContent).toBe('none');
        expect(hostMetrics.demoAfterDisplay).toBe('none');
        expect(hostMetrics.grainPointerEvents).toBe('none');
        expect(hostMetrics.grainZIndex).toBe('9999');
        expect(hostMetrics.headerZIndex).toBe('10010');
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

  test('collapses [data-demo-window] to 540px on mobile without overflow and serves /data-policy and /demo routes', async ({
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
            computedHeight: getComputedStyle(demoWindow).height,
            renderedHeight: Math.round(rect.height),
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
          };
        });

        expect(mobileMetrics.computedHeight).toBe('540px');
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

    const demoRedirectRes = await fetch(`${requirePreviewOrigin()}/demo`, {
      redirect: 'manual',
    });
    expect(demoRedirectRes.status).toBe(302);
    expect(demoRedirectRes.headers.get('location')).toBe('/demo/');
  });
});
