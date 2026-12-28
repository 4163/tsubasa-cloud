import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { runCapture, DEFAULT_SURFACES } from '../../scripts/capture-frontend-audit.mjs';
import { SMALL_UPLOAD_FAST_PATH_BYTES } from '../../src/shared/storageLimits.js';
import {
  applyTheme,
  assertGeometryParity,
  assertNoGoldTextOnLight,
  assertWcagContrast,
  attachPageErrorGuards,
  measureShellGeometry,
  runAxeAudit,
  startDemoPreviewServer,
  waitForWorkspaceIdle,
  type PageErrorGuard,
  type StartedDemoPreviewServer,
} from './helpers.js';

let previewServer: StartedDemoPreviewServer | null = null;

function requirePreviewUrl(): string {
  if (!previewServer) {
    throw new Error('Demo preview server was not initialized.');
  }
  return previewServer.url;
}

async function withGuardedDemoPage<T>(
  page: Page,
  fn: (guard: PageErrorGuard) => Promise<T>,
  options: { skipGoto?: boolean } = {}
): Promise<T> {
  const guard = attachPageErrorGuards(page);
  try {
    if (!options.skipGoto) {
      await guard.race(page.goto(requirePreviewUrl(), { waitUntil: 'domcontentloaded' }));
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
    }
    const result = await fn(guard);
    guard.assertNoErrors();
    return result;
  } finally {
    guard.dispose();
  }
}

async function switchDemoPool(page: Page, poolId: string, guard: PageErrorGuard): Promise<void> {
  const poolSelect = page.locator('select[aria-label="Select active storage pool"]');
  await poolSelect.selectOption(poolId);
  await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
}

async function dragPoint(target: Locator): Promise<{ x: number; y: number }> {
  return target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
}

async function rowBorderPoint(row: Locator): Promise<{ x: number; y: number }> {
  return row.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const position = { x: rect.left + rect.width / 2, y: Math.ceil(rect.bottom) - 1 };
    if (document.elementFromPoint(position.x, position.y) !== element) throw new Error('Missing row gap');
    return position;
  });
}

async function createIsolatedContext(
  browser: Browser,
  options: {
    viewport: { width: number; height: number };
    hasTouch?: boolean;
    isMobile?: boolean;
  }
) {
  return browser.newContext(options);
}

test.beforeAll(async () => {
  previewServer = await startDemoPreviewServer();
});

test.afterAll(async () => {
  if (previewServer) {
    const server = previewServer;
    previewServer = null;
    await server.close();
  }
});

test.describe('Mode A (Demo) Playwright E2E', () => {
  test('frontend audit rejects HTTP 503 before writing screenshots', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(503).end('Unavailable');
    });
    const outDir = test.info().outputPath('failed-audit');
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing audit server port');
      await expect(runCapture({
        url: `http://127.0.0.1:${address.port}`,
        outDir,
        distDir: '',
        surfaces: DEFAULT_SURFACES,
      })).rejects.toThrow(/HTTP 503/);
      expect(fs.existsSync(outDir)).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('virtualized FileTable keeps flat DOM row count and enforces 36px/44px/64px row heights', async ({
    browser,
  }) => {
    const desktopCtx = await createIsolatedContext(browser, {
      viewport: { width: 1366, height: 768 },
    });
    try {
      const page = await desktopCtx.newPage();
      await withGuardedDemoPage(page, async (guard) => {
        await switchDemoPool(page, '2', guard);

        const searchInput = page.getByRole('textbox', {
          name: 'Search pooled files and directories',
        });
        await searchInput.fill('flac');
        await searchInput.press('Enter');

        await guard.race(
          page.waitForFunction(() => {
            const grid = document.querySelector<HTMLElement>('[role="grid"][aria-label="Files"]');
            if (!grid || grid.closest('[inert]')) return false;
            const total = Number(grid.getAttribute('aria-rowcount') ?? '0');
            return total > 100;
          })
        );

        const initialMetrics = await page.evaluate(() => {
          const grid = document.querySelector<HTMLElement>('[role="grid"][aria-label="Files"]');
          const viewport = grid?.querySelector<HTMLElement>('[data-file-table-viewport="true"]');
          const rows = Array.from(viewport?.querySelectorAll<HTMLElement>('[role="row"]') ?? []);
          return {
            ariaRowCount: Number(grid?.getAttribute('aria-rowcount') ?? '0'),
            renderedRowCount: rows.length,
            firstRowHeight: rows[0]?.getBoundingClientRect().height ?? 0,
            firstRowIndex: Number(rows[0]?.getAttribute('aria-rowindex') ?? '0'),
          };
        });

        expect(initialMetrics.ariaRowCount).toBeGreaterThan(100);
        expect(initialMetrics.renderedRowCount).toBeGreaterThan(5);
        expect(initialMetrics.renderedRowCount).toBeLessThan(60);
        expect(Math.abs(initialMetrics.firstRowHeight - 36)).toBeLessThanOrEqual(1);

        await page.evaluate(() => {
          const viewport = document.querySelector<HTMLElement>('[data-file-table-viewport="true"]');
          if (viewport) viewport.scrollTop = 3600;
        });

        await guard.race(
          page.waitForFunction(() => {
            const rows = Array.from(
              document.querySelectorAll<HTMLElement>('[data-file-table-viewport="true"] [role="row"]')
            );
            return rows.some((r) => Number(r.getAttribute('aria-rowindex') ?? '0') > 80);
          })
        );

        const scrolledMetrics = await page.evaluate(() => {
          const rows = Array.from(
            document.querySelectorAll<HTMLElement>('[data-file-table-viewport="true"] [role="row"]')
          );
          return {
            renderedRowCount: rows.length,
            maxRowIndex: Math.max(...rows.map((r) => Number(r.getAttribute('aria-rowindex') ?? '0'))),
          };
        });

        expect(scrolledMetrics.renderedRowCount).toBeLessThan(60);
        expect(scrolledMetrics.maxRowIndex).toBeGreaterThan(80);
      });
    } finally {
      await desktopCtx.close();
    }

    const coarseCtx = await createIsolatedContext(browser, {
      viewport: { width: 1366, height: 768 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const page = await coarseCtx.newPage();
      await withGuardedDemoPage(page, async () => {
        const mediaState = await page.evaluate(() => ({
          isCoarse: window.matchMedia('(pointer: coarse)').matches,
          isMobileWidth: window.matchMedia('(max-width: 768px)').matches,
          rowHeight:
            document
              .querySelector<HTMLElement>('[data-file-table-viewport="true"] [role="row"][aria-rowindex="2"]')
              ?.getBoundingClientRect().height ?? 0,
        }));
        expect(mediaState.isCoarse).toBe(true);
        expect(mediaState.isMobileWidth).toBe(false);
        expect(Math.abs(mediaState.rowHeight - 44)).toBeLessThanOrEqual(1);
      });
    } finally {
      await coarseCtx.close();
    }

    const mobileCtx = await createIsolatedContext(browser, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const page = await mobileCtx.newPage();
      await withGuardedDemoPage(page, async () => {
        const rowHeight = await page.evaluate(
          () =>
            document
              .querySelector<HTMLElement>('[data-file-table-viewport="true"] [role="row"][aria-rowindex="2"]')
              ?.getBoundingClientRect().height ?? 0
        );
        expect(Math.abs(rowHeight - 64)).toBeLessThanOrEqual(1);
      });
    } finally {
      await mobileCtx.close();
    }
  });

  test('marquee drag-select auto-scrolls viewport and suppresses trailing click reset', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await withGuardedDemoPage(page, async (guard) => {
      await switchDemoPool(page, '2', guard);

      const searchInput = page.getByRole('textbox', {
        name: 'Search pooled files and directories',
      });
      await searchInput.fill('flac');
      await searchInput.press('Enter');

      await guard.race(
        page.waitForFunction(() => {
          const viewport = document.querySelector<HTMLElement>('[data-file-table-viewport="true"]');
          return Boolean(viewport && viewport.scrollHeight > viewport.clientHeight * 2);
        })
      );

      const coords = await page.evaluate(() => {
        const viewport = document.querySelector<HTMLElement>('[data-file-table-viewport="true"]');
        const gutter = viewport?.querySelector<HTMLElement>('[data-marquee-gutter="true"]');
        if (!viewport || !gutter) {
          throw new Error('Marquee gutter or table viewport missing');
        }
        const vpRect = viewport.getBoundingClientRect();
        const gutterRect = gutter.getBoundingClientRect();
        return {
          startX: gutterRect.left + gutterRect.width / 2,
          startY: gutterRect.top + gutterRect.height / 2,
          dragX: vpRect.left + 120,
          bottomEdgeY: vpRect.bottom - 8,
        };
      });

      await page.mouse.move(coords.startX, coords.startY);
      await page.mouse.down();
      await page.mouse.move(coords.dragX, coords.startY + 40, { steps: 3 });
      await page.mouse.move(coords.dragX, coords.bottomEdgeY, { steps: 4 });

      await guard.race(
        page.waitForFunction(() => {
          const viewport = document.querySelector<HTMLElement>('[data-file-table-viewport="true"]');
          return Boolean(viewport && viewport.scrollTop > 40);
        })
      );

      await page.mouse.up();

      const afterUp = await page.evaluate(() => {
        const viewport = document.querySelector<HTMLElement>('[data-file-table-viewport="true"]');
        const selectedRows = document.querySelectorAll(
          '[data-file-table-viewport="true"] [role="row"][aria-selected="true"]'
        );
        return {
          scrollTop: viewport?.scrollTop ?? 0,
          selectedCount: selectedRows.length,
        };
      });

      expect(afterUp.scrollTop).toBeGreaterThan(40);
      expect(afterUp.selectedCount).toBeGreaterThan(1);
      await expect(page.getByRole('button', { name: 'Clear selection' })).toBeVisible();
    });
  });

  test('keyboard navigation works and silences table/workspace shortcuts while a dialog is open', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await withGuardedDemoPage(page, async () => {
      const selectedRows = page.locator(
        '[data-file-table-viewport="true"] [role="row"][aria-selected="true"]'
      );

      await page.keyboard.press('ArrowDown');
      await expect(selectedRows).toHaveCount(1);
      await expect(selectedRows.first()).toHaveAttribute('aria-rowindex', '2');

      await page.keyboard.press('Shift+ArrowDown');
      await page.keyboard.press('Shift+ArrowDown');
      await expect(selectedRows).toHaveCount(3);

      await page.keyboard.press('End');
      await expect(selectedRows).toHaveCount(1);
      await expect(selectedRows.first()).toContainText('Welcome to Tsubasa~.txt');

      await page.keyboard.press('Home');
      await expect(selectedRows).toHaveCount(1);
      await expect(selectedRows.first()).toHaveAttribute('aria-rowindex', '2');

      await page.keyboard.press('w');
      await expect(selectedRows).toHaveCount(1);
      await expect(selectedRows.first()).toContainText('Welcome to Tsubasa~.txt');

      await page.keyboard.press('Control+a');
      await expect(selectedRows).toHaveCount(8);

      await page.keyboard.press('Escape');
      await expect(selectedRows).toHaveCount(0);

      await page.keyboard.press('ArrowDown');
      await expect(selectedRows).toHaveCount(1);

      await page.keyboard.press('Control+Shift+N');
      const modal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
      await expect(modal).toBeVisible();
      await expect(modal).toContainText('New folder');

      const folderInput = modal.getByLabel('Folder name');
      await expect(folderInput).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Delete');
      await page.keyboard.press('Control+a');

      await expect(modal).toBeVisible();
      await expect(selectedRows).toHaveCount(1);
      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', {
          hasText: 'Welcome to Tsubasa~.txt',
        })
      ).toHaveCount(1);

      await page.keyboard.press('Escape');
      await expect(modal).toBeHidden();
    });
  });

  test('internal drag-drop moves files to folders/breadcrumbs and external drop opens UploadDrawer', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await withGuardedDemoPage(page, async (guard) => {
      const dispatchInternalDrop = async (sourceText: string, targetSelector: string) => {
        await page.evaluate(
          ({ srcText, targetSel }) => {
            const rows = Array.from(
              document.querySelectorAll<HTMLElement>('[data-file-table-viewport="true"] [data-row="true"]')
            );
            const sourceEl = rows.find((el) => el.textContent?.includes(srcText));
            if (!sourceEl) {
              throw new Error(`Drag source "${srcText}" not found`);
            }

            let targetEl: HTMLElement | null = null;
            if (targetSel.startsWith('row:')) {
              const targetText = targetSel.slice(4);
              targetEl = rows.find((el) => el.textContent?.includes(targetText)) ?? null;
            } else {
              targetEl = document.querySelector<HTMLElement>(targetSel);
            }
            if (!targetEl) {
              throw new Error(`Drag target "${targetSel}" not found`);
            }

            const dt = new DataTransfer();
            sourceEl.dispatchEvent(
              new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt })
            );
            targetEl.dispatchEvent(
              new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })
            );
            targetEl.dispatchEvent(
              new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })
            );
            sourceEl.dispatchEvent(
              new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt })
            );
          },
          { srcText: sourceText, targetSel: targetSelector }
        );
      };

      await dispatchInternalDrop('Welcome to Tsubasa~.txt', 'row:Documents');
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', {
          hasText: 'Welcome to Tsubasa~.txt',
        })
      ).toHaveCount(0);

      await page
        .locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'Documents' })
        .dblclick();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', {
          hasText: 'Welcome to Tsubasa~.txt',
        })
      ).toHaveCount(1);

      await dispatchInternalDrop(
        'Welcome to Tsubasa~.txt',
        'nav[aria-label="Breadcrumb"] button:first-child'
      );
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

      await page.locator('nav[aria-label="Breadcrumb"] button', { hasText: 'All files' }).click();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', {
          hasText: 'Welcome to Tsubasa~.txt',
        })
      ).toHaveCount(1);

      await page.evaluate(() => {
        const viewport = document.querySelector<HTMLElement>('[data-file-table-viewport="true"]');
        const bodyContainer = viewport?.children[1];
        const dropZone = bodyContainer?.children[1] as HTMLElement | undefined;
        if (!dropZone) {
          throw new Error('FileTable external drop zone not found');
        }
        const dt = new DataTransfer();
        dt.items.add(new File(['external drop bytes'], 'dropped-e2e.txt', { type: 'text/plain' }));
        dropZone.dispatchEvent(
          new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt })
        );
        dropZone.dispatchEvent(
          new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })
        );
        dropZone.dispatchEvent(
          new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })
        );
      });

      const uploadDrawer = page.locator('dialog[data-tsubasa-dialog="drawer-sheet"][open]');
      await expect(uploadDrawer).toBeVisible();
      await expect(uploadDrawer).toContainText('dropped-e2e.txt');
      await uploadDrawer.getByRole('button', { name: 'Cancel' }).click();
      await expect(uploadDrawer).toBeHidden();
    });
  });

  for (const targetKind of ['file label', 'folder body'] as const) {
    test(`external drop on ${targetKind} preserves upload feedback and destination`, async ({ page }) => {
      await page.setViewportSize({ width: 1366, height: 400 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await withGuardedDemoPage(page, async (guard) => {
        const rows = page.locator('[data-file-table-viewport="true"] [role="row"]');
        if (targetKind === 'file label') {
          await rows.filter({ hasText: 'Documents' }).dblclick();
          await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        }

        const name = targetKind === 'file label' ? 'Apartment-Lease-2026.pdf' : 'Documents';
        const target = rows.filter({ hasText: name }).getByText(name, { exact: true });
        const viewport = page.locator('[data-file-table-viewport="true"]');
        await expect.poll(() => viewport.evaluate((element) => element.scrollHeight - element.clientHeight))
          .toBeGreaterThan(0);

        const dataTransfer = await page.evaluateHandle(() => {
          const transfer = new DataTransfer();
          transfer.items.add(new File(['row drop bytes'], 'row-drop-e2e.txt', { type: 'text/plain' }));
          return transfer;
        });

        try {
          await target.dispatchEvent('dragenter', { dataTransfer });
          await target.dispatchEvent('dragover', { dataTransfer });

          const prompt = page.getByRole('heading', { name: 'Drop files to upload', exact: true });
          if (targetKind === 'folder body') {
            await expect(prompt).toHaveCount(0);
            expect(await viewport.evaluate((element) => element.scrollTop)).toBe(0);
          } else {
            await expect(prompt).toBeVisible();
            expect(await viewport.evaluate((element) => element.scrollTop)).toBe(0);
          }

          await target.dispatchEvent('drop', { dataTransfer });
          const drawer = page.locator('dialog[aria-label="Upload files"][open]');
          await expect(drawer).toBeVisible();
          await expect(drawer).toContainText('row-drop-e2e.txt');
          await expect(drawer.getByText('/Documents', { exact: true })).toBeVisible();
          await drawer.getByRole('button', { name: 'Cancel', exact: true }).click();
          await expect(drawer).toBeHidden();
        } finally {
          await dataTransfer.dispose();
        }
      });
    });
  }

  test('external upload reveal waits for stationary dwell and cancels pending movement', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 400 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await withGuardedDemoPage(page, async (guard) => {
      const rows = page.locator('[data-file-table-viewport="true"] [role="row"]');
      await rows.filter({ hasText: 'Documents' }).dblclick();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      const viewport = page.locator('[data-file-table-viewport="true"]');
      const file = rows.filter({ hasText: 'Apartment-Lease-2026.pdf' });
      const anchor = await dragPoint(file.getByText('Apartment-Lease-2026.pdf', { exact: true }));
      const gap = await rowBorderPoint(file);
      const exit = await dragPoint(page.getByRole('textbox', { name: 'Search pooled files and directories' }));
      const folder = await dragPoint(rows.getByText('.. (Parent directory)', { exact: true }));
      const transfer = await page.evaluateHandle(() => {
        const data = new DataTransfer();
        data.items.add(new File(['dwell'], 'dwell.txt', { type: 'text/plain' }));
        return data;
      });
      await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
      await page.clock.pauseAt(new Date('2030-01-01T00:00:01Z'));
      const move = async (position: { x: number; y: number }) => {
        await page.evaluate(({ position: next, transfer: dataTransfer }) => {
          const target = document.elementFromPoint(next.x, next.y);
          if (!target) throw new Error('Drag coordinate has no target');
          for (const type of ['dragenter', 'dragover']) {
            target.dispatchEvent(new DragEvent(type, {
              bubbles: true, cancelable: true, clientX: next.x, clientY: next.y, dataTransfer,
            }));
          }
        }, { position, transfer });
      };
      const scrollTop = () => viewport.evaluate((element) => element.scrollTop);
      const reset = async () => {
        await move(exit);
        await viewport.evaluate((element) => { element.scrollTop = 0; });
        await page.clock.runFor(16);
      };
      try {
        for (const start of [anchor, await dragPoint(file.locator('[data-marquee-gutter="true"]'))]) {
          await move(start);
          await expect(page.getByRole('heading', { name: 'Drop files to upload', exact: true })).toBeVisible();
          await page.clock.runFor(399);
          expect(await scrollTop()).toBe(0);
          await move({ x: start.x, y: start.y + 8 });
          await page.clock.runFor(1);
          expect(await scrollTop()).toBeGreaterThan(0);
          await viewport.evaluate((element) => { element.scrollTop = 0; });
          await move(start);
          await page.clock.runFor(400);
          expect(await scrollTop()).toBe(0);
          await reset();
        }

        await move(anchor);
        await page.clock.runFor(200);
        await move({ x: anchor.x + 5, y: anchor.y });
        await page.clock.runFor(199);
        await move({ x: anchor.x + 10, y: anchor.y });
        await page.clock.runFor(399);
        expect(await scrollTop()).toBe(0);
        await page.clock.runFor(1);
        expect(await scrollTop()).toBeGreaterThan(0);
        await reset();

        const zone = await page.locator('[data-upload-drop-zone]').evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + 4 };
        });
        for (const cancel of [gap, folder, zone, exit]) {
          await move(anchor);
          await page.clock.runFor(399);
          await move(cancel);
          await page.clock.runFor(400);
          expect(await scrollTop()).toBe(0);
          await reset();
        }
      } finally {
        await transfer.dispose();
      }
    });
  });

  test('held external file drag keeps feedback and geometry stable across file rows', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 400 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await withGuardedDemoPage(page, async (guard) => {
      await switchDemoPool(page, '2', guard);
      const search = page.getByRole('textbox', { name: 'Search pooled files and directories' });
      await search.fill('.flac');
      await search.press('Enter');
      await expect.poll(async () => Number(await page.getByRole('grid', { name: 'Files', exact: true })
        .getAttribute('aria-rowcount'))).toBeGreaterThan(50);
      const rows = page.locator('[data-file-table-viewport="true"] [role="row"]');
      const viewport = page.locator('[data-file-table-viewport="true"]');
      const prompt = page.getByRole('heading', { name: 'Drop files to upload', exact: true });
      const file = rows.first();
      const fileLabel = file.getByText(/\.flac$/i);
      const geometry = () => viewport.evaluate((element) => {
        const zone = element.querySelector<HTMLElement>('[data-upload-drop-zone]');
        if (!zone) throw new Error('Upload drop zone missing');
        return { scrollHeight: element.scrollHeight, viewportHeight: element.clientHeight,
          zoneHeight: zone.getBoundingClientRect().height };
      });
      const initialGeometry = await geometry();
      expect(initialGeometry.scrollHeight).toBeGreaterThan(initialGeometry.viewportHeight);
      await page.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
      await page.clock.pauseAt(new Date('2030-01-01T00:00:01Z'));
      const payloadPath = test.info().outputPath('held-file.txt');
      fs.writeFileSync(payloadPath, 'external held file');
      const session = await page.context().newCDPSession(page);
      const data = { items: [], files: [payloadPath], dragOperationsMask: 1 };
      const move = async (position: { x: number; y: number }) => {
        await session.send('Input.dispatchDragEvent', { type: 'dragOver', ...position, data });
        await page.clock.runFor(16);
      };
      const resetScroll = async () => {
        await viewport.evaluate((element) => { element.scrollTop = 0; });
        await page.clock.runFor(16);
        await expect(rows.first()).toHaveAttribute('aria-rowindex', '2');
      };
      const initialLabel = await fileLabel.evaluateHandle((element) => element);
      try {
        const border = await rowBorderPoint(file);
        await session.send('Input.dispatchDragEvent', { type: 'dragEnter', ...border, data });
        await move(border);
        await expect(prompt).toHaveCount(0);
        expect(await viewport.evaluate((element) => element.scrollTop)).toBe(0);

        await move(await dragPoint(fileLabel));
        await page.clock.runFor(400);
        await expect(prompt).toBeInViewport();
        await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        expect(await geometry()).toEqual(initialGeometry);
        await expect.poll(() => initialLabel.evaluate((element) => element.isConnected)).toBe(false);
        await move(await dragPoint(search));
        await expect(prompt).toHaveCount(0);
        expect(await geometry()).toEqual(initialGeometry);

        await resetScroll();
        await move(await dragPoint(fileLabel));
        await page.clock.runFor(400);
        await expect(prompt).toBeInViewport();
        await move(await dragPoint(page.locator('[data-upload-drop-zone]')));
        await expect(prompt).toBeInViewport();
        await resetScroll();
        for (const position of [
          await dragPoint(file.getByRole('checkbox')),
          await rowBorderPoint(file),
          await dragPoint(rows.nth(1).getByText(/\.flac$/i)),
        ]) {
          await move(position);
          await page.clock.runFor(400);
          await expect(prompt).toBeVisible();
          expect(await geometry()).toEqual(initialGeometry);
          expect(await viewport.evaluate((element) => element.scrollTop)).toBe(0);
        }

        await move(await dragPoint(search));
        await expect(prompt).toHaveCount(0);
        expect(await geometry()).toEqual(initialGeometry);
      } finally {
        await session.send('Input.dispatchDragEvent', { type: 'dragCancel', x: 0, y: 0, data });
        await session.detach();
        await initialLabel.dispose();
        fs.unlinkSync(payloadPath);
      }
    });
  });

  test('dialog lifecycle covers WAAPI data-closing, reduced-motion skip, focus restore, and non-blocking background uploads', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await withGuardedDemoPage(page, async () => {
      const changesBtn = page.getByRole('button', { name: 'Changes', exact: true }).first();
      await changesBtn.click();

      const drawer = page.locator('dialog[data-tsubasa-dialog="drawer-sheet"][open]');
      await expect(drawer).toBeVisible();
      await expect(drawer).toHaveAttribute('closedby', 'any');

      await page.evaluate(() => {
        const win = window as unknown as { __observedClosing?: boolean };
        win.__observedClosing = false;
        const el = document.querySelector('dialog[data-tsubasa-dialog="drawer-sheet"][open]');
        if (!el) throw new Error('DrawerSheet not found for WAAPI observer');
        const observer = new MutationObserver(() => {
          if (el.hasAttribute('data-closing')) {
            win.__observedClosing = true;
          }
        });
        observer.observe(el, { attributes: true, attributeFilter: ['data-closing'] });
      });

      await drawer.getByRole('button', { name: 'Close drawer' }).click();
      await expect(drawer).toBeHidden();

      const observedAnimatedClose = await page.evaluate(
        () => (window as unknown as { __observedClosing?: boolean }).__observedClosing === true
      );
      expect(observedAnimatedClose).toBe(true);

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await changesBtn.click();
      await expect(drawer).toBeVisible();

      await page.evaluate(() => {
        const win = window as unknown as { __observedReducedClosing?: boolean };
        win.__observedReducedClosing = false;
        const el = document.querySelector('dialog[data-tsubasa-dialog="drawer-sheet"][open]');
        if (!el) throw new Error('DrawerSheet not found for reduced-motion observer');
        const observer = new MutationObserver(() => {
          if (el.hasAttribute('data-closing')) {
            win.__observedReducedClosing = true;
          }
        });
        observer.observe(el, { attributes: true, attributeFilter: ['data-closing'] });
      });

      await drawer.getByRole('button', { name: 'Close drawer' }).click();
      await expect(drawer).toBeHidden();

      const observedReducedClose = await page.evaluate(
        () => (window as unknown as { __observedReducedClosing?: boolean }).__observedReducedClosing === true
      );
      expect(observedReducedClose).toBe(false);
      await page.emulateMedia({ reducedMotion: 'no-preference' });

      const newFolderBtn = page.getByRole('button', { name: 'New folder' });
      await newFolderBtn.focus();
      await newFolderBtn.click();
      const modal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
      await expect(modal).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(modal).toBeHidden();
      await expect(newFolderBtn).toBeFocused();

      const fileInput = page.locator('input[type="file"]:not([webkitdirectory]):not([accept*=".json"])');
      const apiRequests: string[] = [];
      page.on('request', (request) => {
        const { pathname } = new URL(request.url());
        if (pathname.startsWith('/api/')) apiRequests.push(`${request.method()} ${pathname}`);
      });
      const largePayload = Buffer.alloc(SMALL_UPLOAD_FAST_PATH_BYTES + 1, 65);
      const payload = Buffer.alloc(2 * 1024 * 1024, 65);
      await fileInput.setInputFiles([
        { name: 'bg-upload-1.bin', mimeType: 'application/octet-stream', buffer: largePayload },
        { name: 'bg-upload-2.bin', mimeType: 'application/octet-stream', buffer: payload },
        { name: 'bg-upload-3.bin', mimeType: 'application/octet-stream', buffer: payload },
        { name: 'bg-upload-4.bin', mimeType: 'application/octet-stream', buffer: payload },
        { name: 'bg-upload-5.bin', mimeType: 'application/octet-stream', buffer: payload },
        { name: 'bg-upload-6.bin', mimeType: 'application/octet-stream', buffer: payload },
      ]);

      const uploadDrawer = page.locator('dialog[aria-label="Upload files"][open]');
      await expect(uploadDrawer).toBeVisible();
      const startBtn = uploadDrawer.getByRole('button', { name: 'Start upload' });
      await expect(startBtn).toBeEnabled();
      await startBtn.click();

      await expect(uploadDrawer).toHaveAttribute('closedby', 'any');
      await expect(uploadDrawer.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
      await expect(uploadDrawer.getByRole('button', { name: 'Pause all' })).toBeVisible();
      await expect(uploadDrawer.getByRole('button', { name: 'Cancel all' })).toBeVisible();

      const activityBar = page.locator('[data-transfer-activity-bar="true"]');
      const uploadPill = activityBar.locator('[data-transfer-pill="upload"]');
      await expect(activityBar).toBeVisible();
      await expect(uploadPill).toBeVisible();

      await page.keyboard.press('Escape');
      await expect(uploadDrawer).toBeHidden();
      await expect(uploadPill).toBeVisible();

      await uploadPill.getByRole('button', { name: 'Pause upload' }).click();
      await expect(uploadPill.getByRole('button', { name: 'Resume upload' })).toBeVisible({
        timeout: 10_000,
      });

      await fileInput.setInputFiles([
        {
          name: 'queued-while-paused.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('appended while paused'),
        },
      ]);
      await expect(uploadDrawer).toBeVisible();
      await expect(uploadDrawer).toContainText('queued-while-paused.txt');
      await uploadDrawer.getByRole('button', { name: 'Add to queue' }).click();
      await expect(uploadDrawer).toContainText('bg-upload-1.bin');
      await expect(uploadDrawer).toContainText('queued-while-paused.txt');

      await uploadDrawer.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(uploadDrawer).toBeHidden();

      await uploadPill.getByRole('button', { name: 'Resume upload' }).click();
      await expect(uploadPill).toBeHidden({ timeout: 15_000 });
      await expect(activityBar).toBeHidden({ timeout: 15_000 });
      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'bg-upload-1.bin' })
      ).toHaveCount(1);
      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'bg-upload-6.bin' })
      ).toHaveCount(1);
      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'queued-while-paused.txt' })
      ).toHaveCount(1);

      await fileInput.setInputFiles([
        { name: 'cancel-check-1.bin', mimeType: 'application/octet-stream', buffer: largePayload },
        { name: 'cancel-check-2.bin', mimeType: 'application/octet-stream', buffer: payload },
        { name: 'cancel-check-3.bin', mimeType: 'application/octet-stream', buffer: payload },
        { name: 'cancel-check-4.bin', mimeType: 'application/octet-stream', buffer: payload },
        { name: 'cancel-check-5.bin', mimeType: 'application/octet-stream', buffer: payload },
        { name: 'cancel-check-6.bin', mimeType: 'application/octet-stream', buffer: payload },
      ]);
      await expect(uploadDrawer).toBeVisible();
      await uploadDrawer.getByRole('button', { name: 'Start upload' }).click();

      await uploadDrawer.getByRole('button', { name: 'Cancel cancel-check-6.bin' }).click();
      await expect(uploadDrawer.getByRole('button', { name: 'Retry cancel-check-6.bin' })).toBeVisible();
      await expect(uploadDrawer.getByRole('button', { name: 'Dismiss cancel-check-6.bin' })).toBeVisible();
      await uploadDrawer.getByRole('button', { name: 'Dismiss cancel-check-6.bin' }).click();
      await expect(uploadDrawer).not.toContainText('cancel-check-6.bin');

      await page.keyboard.press('Escape');
      await expect(uploadDrawer).toBeHidden();
      await expect(uploadPill).toBeVisible();

      await uploadPill.getByRole('button', { name: 'Cancel upload' }).click();
      await expect(uploadPill.getByRole('button', { name: 'Retry cancelled uploads' })).toBeVisible({
        timeout: 10_000,
      });
      await expect(uploadPill.getByRole('button', { name: 'Dismiss upload' })).toBeVisible();

      await uploadPill.locator('[data-transfer-open="upload"]').click();
      await expect(uploadDrawer).toBeVisible();
      await expect(uploadDrawer).toContainText('cancel-check-1.bin');
      await page.keyboard.press('Escape');
      await expect(uploadDrawer).toBeHidden();

      await uploadPill.getByRole('button', { name: 'Dismiss upload' }).click();
      await expect(activityBar).toBeHidden();
      expect(apiRequests).toEqual([]);
    });
  });

  test('UploadDrawer conflict actions, MoveConflictModal, ExternalChangesDrawer, and ShareModal work end-to-end', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await withGuardedDemoPage(page, async (guard) => {
      const fileInput = page.locator('input[type="file"]:not([webkitdirectory]):not([accept*=".json"])');
      await fileInput.setInputFiles([
        {
          name: 'Welcome to Tsubasa~.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('updated welcome content for conflict check'),
        },
        {
          name: 'fresh-upload.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('brand new file'),
        },
      ]);

      const uploadDrawer = page.locator('dialog[aria-label="Upload files"][open]');
      await expect(uploadDrawer).toBeVisible();
      await expect(uploadDrawer).toContainText('1 file already exists');
      await uploadDrawer
        .getByRole('group', { name: 'Apply conflict action to all conflicting files' })
        .getByRole('button', { name: 'Keep both' })
        .click();
      await uploadDrawer.getByRole('button', { name: 'Start upload' }).click();
      await expect(uploadDrawer.getByRole('button', { name: 'Pause all' })).toBeHidden({
        timeout: 15_000,
      });
      await expect(uploadDrawer.getByText('Complete').first()).toBeVisible({
        timeout: 15_000,
      });
      await uploadDrawer.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(uploadDrawer).toBeHidden();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'fresh-upload.txt' })
      ).toHaveCount(1);

      await page
        .locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'Documents' })
        .dblclick();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

      await fileInput.setInputFiles([
        {
          name: 'Welcome to Tsubasa~.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('nested copy that collides at root'),
        },
      ]);
      await expect(uploadDrawer).toBeVisible();
      await uploadDrawer.getByRole('button', { name: 'Start upload' }).click();
      await expect(uploadDrawer.getByRole('button', { name: 'Pause all' })).toBeHidden({
        timeout: 15_000,
      });
      await expect(uploadDrawer.getByText('Complete').first()).toBeVisible({
        timeout: 15_000,
      });
      await uploadDrawer.getByRole('button', { name: 'Close', exact: true }).click();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

      const nestedWelcome = page.locator('[data-file-table-viewport="true"] [role="row"]', {
        hasText: 'Welcome to Tsubasa~.txt',
      });
      await nestedWelcome.getByRole('checkbox').click();
      await page.getByRole('button', { name: 'Cut selected items' }).click();

      await page.locator('nav[aria-label="Breadcrumb"] button', { hasText: 'All files' }).click();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await page.getByRole('button', { name: /Paste/i }).click();

      const conflictModal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
      await expect(conflictModal).toBeVisible();
      await expect(conflictModal).toContainText('File already exists');
      await expect(conflictModal.getByRole('button', { name: 'Skip' })).toBeVisible();
      await expect(conflictModal.getByRole('button', { name: 'Overwrite' })).toBeVisible();
      await conflictModal.getByRole('button', { name: 'Keep both' }).click();
      await expect(conflictModal).toBeHidden();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

      await page.getByRole('button', { name: 'Changes', exact: true }).first().click();
      const changesDrawer = page.locator('dialog[aria-label="External modifications"][open]');
      await expect(changesDrawer).toBeVisible();

      const accountSelect = changesDrawer.locator('select[aria-label="Select connected account"]');
      await accountSelect.selectOption('demo-acc-3');
      await expect(changesDrawer).toContainText('raw-camera-dump-4k.mov');
      await expect(changesDrawer.getByRole('button', { name: /Auto-rebalance/i })).toBeVisible();

      await accountSelect.selectOption('demo-acc-4');
      await expect(changesDrawer).toContainText('draft-presentation.pdf');
      await changesDrawer.getByRole('button', { name: 'Review individually' }).click();
      await expect(changesDrawer).toContainText('sketchbook-scan-04.png');
      await expect(changesDrawer).toContainText('budget-2026.xlsx');
      await changesDrawer.getByRole('button', { name: 'Remove from Tsubasa' }).click();
      await expect(changesDrawer).not.toContainText('draft-presentation.pdf');
      await changesDrawer.getByRole('button', { name: 'Close drawer' }).click();
      await expect(changesDrawer).toBeHidden();

      await switchDemoPool(page, '2', guard);
      const firstRow = page.locator('[data-file-table-viewport="true"] [role="row"][aria-rowindex="2"]');
      await firstRow.getByRole('button', { name: /^Share / }).click();

      const shareModal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
      await expect(shareModal).toBeVisible();
      await expect(shareModal).toContainText('Share via Drive');

      const driveListbox = shareModal.getByRole('listbox', {
        name: 'Select empty drives for Share Pool',
      });
      await expect(driveListbox).toBeVisible();
      await expect(driveListbox).toContainText('Yotsugi Ononoki');

      await shareModal.getByRole('button', { name: 'Auto-select' }).click();
      const submitShare = shareModal.getByRole('button', { name: 'Share', exact: true });
      await expect(submitShare).toBeEnabled();
      await submitShare.click();

      await expect(shareModal).toContainText('Share links ready', { timeout: 15_000 });
      await expect(shareModal).toHaveAttribute('closedby', 'any', { timeout: 15_000 });
      await shareModal.getByRole('button', { name: 'Done' }).click();
      await expect(shareModal).toBeHidden();
    });
  });

  test('passes axe-core, WCAG AAA 7:1 contrast, zero gold text on light, grain pointer-events, and unclipped ActionPortal', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await withGuardedDemoPage(page, async (guard) => {
      await applyTheme(page, 'light');
      await assertWcagContrast(page, { minRatio: 7.0 });
      await assertNoGoldTextOnLight(page);

      const grainPointerEventsLight = await page.evaluate(() => {
        const grain = document.querySelector<HTMLElement>('.grain-overlay');
        if (!grain) throw new Error('.grain-overlay element missing');
        return getComputedStyle(grain).pointerEvents;
      });
      expect(grainPointerEventsLight).toBe('none');

      const desktopPortalCheck = await page.evaluate(() => {
        const header = document.querySelector<HTMLElement>('header');
        const portal = header?.nextElementSibling?.querySelector<HTMLElement>(
          '[data-action-portal-bar="true"]'
        );
        if (!portal) throw new Error('ActionPortal bar element missing');
        const portalRect = portal.getBoundingClientRect();
        const buttons = Array.from(portal.querySelectorAll<HTMLButtonElement>('button')).filter(
          (btn) => getComputedStyle(btn).display !== 'none' && btn.getBoundingClientRect().width > 0
        );
        const verticallyClipped = buttons.filter((btn) => {
          const r = btn.getBoundingClientRect();
          return r.top < portalRect.top - 1 || r.bottom > portalRect.bottom + 1;
        });
        return {
          height: portalRect.height,
          scrollWidth: portal.scrollWidth,
          clientWidth: portal.clientWidth,
          buttonCount: buttons.length,
          clippedCount: verticallyClipped.length,
        };
      });
      expect(Math.abs(desktopPortalCheck.height - 48)).toBeLessThanOrEqual(1);
      expect(desktopPortalCheck.buttonCount).toBeGreaterThan(0);
      expect(desktopPortalCheck.clippedCount).toBe(0);
      expect(desktopPortalCheck.scrollWidth).toBeLessThanOrEqual(desktopPortalCheck.clientWidth);

      await page.setViewportSize({ width: 900, height: 768 });
      await page
        .locator('[data-file-table-viewport="true"] [role="row"][aria-rowindex="2"]')
        .getByRole('checkbox')
        .click();
      await expect(page.getByRole('button', { name: 'Clear selection' })).toBeVisible();

      const narrowPortalCheck = await page.evaluate(() => {
        const header = document.querySelector<HTMLElement>('header');
        const portal = header?.nextElementSibling?.querySelector<HTMLElement>(
          '[data-action-portal-bar="true"]'
        );
        if (!portal) throw new Error('ActionPortal bar missing at narrow width');
        const portalRect = portal.getBoundingClientRect();
        const buttons = Array.from(portal.querySelectorAll<HTMLButtonElement>('button')).filter(
          (btn) => getComputedStyle(btn).display !== 'none' && btn.getBoundingClientRect().width > 0
        );
        const verticallyClipped = buttons.filter((btn) => {
          const r = btn.getBoundingClientRect();
          return r.top < portalRect.top - 1 || r.bottom > portalRect.bottom + 1;
        });
        return {
          height: portalRect.height,
          overflowX: getComputedStyle(portal).overflowX,
          scrollWidth: portal.scrollWidth,
          clientWidth: portal.clientWidth,
          clippedCount: verticallyClipped.length,
        };
      });
      expect(Math.abs(narrowPortalCheck.height - 48)).toBeLessThanOrEqual(1);
      expect(narrowPortalCheck.clippedCount).toBe(0);
      expect(
        narrowPortalCheck.scrollWidth <= narrowPortalCheck.clientWidth ||
          narrowPortalCheck.overflowX === 'auto'
      ).toBe(true);

      await page.setViewportSize({ width: 1366, height: 768 });
      await page.getByRole('button', { name: 'Clear selection' }).click();

      await runAxeAudit(page);

      await applyTheme(page, 'dark');
      await assertWcagContrast(page, { minRatio: 7.0 });
      await runAxeAudit(page);

      await page.locator('nav[aria-label="Main Navigation"]').getByRole('button', { name: 'Trash' }).click();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await guard.race(
        page.waitForFunction(() => {
          const btn = document.querySelector<HTMLButtonElement>('button[aria-label="Empty trash"]');
          return Boolean(btn && !btn.disabled && getComputedStyle(btn).opacity === '1');
        })
      );
      await runAxeAudit(page);

      await page
        .locator('nav[aria-label="Main Navigation"]')
        .getByRole('button', { name: 'All files' })
        .click();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

      await page.getByRole('button', { name: 'New folder' }).click();
      const modal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
      await expect(modal).toBeVisible();
      await runAxeAudit(page);
      await modal.getByLabel('Folder name').fill('Temp Reset Check');
      await modal.getByRole('button', { name: 'Create' }).click();
      await expect(modal).toBeHidden();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'Temp Reset Check' })
      ).toHaveCount(1);

      await page.evaluate(async () => {
        if (!window.__tsubasaDebug) {
          throw new Error('window.__tsubasaDebug missing in demo build');
        }
        await window.__tsubasaDebug.reset();
      });
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'Temp Reset Check' })
      ).toHaveCount(0);
      await expect(
        page.locator('[data-file-table-viewport="true"] [role="row"]', {
          hasText: 'Welcome to Tsubasa~.txt',
        })
      ).toHaveCount(1);
    });
  });

  test('UploadDrawer accepts drops with count-aware ghost tray, preserves overrides, and reports duplicates', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await withGuardedDemoPage(page, async () => {
      const tableDropTarget = page.locator('[data-upload-drop-zone="true"]').first();
      const initialTransfer = await page.evaluateHandle(() => {
        const dt = new DataTransfer();
        dt.items.add(
          new File(['alpha-bytes'], 'alpha-drawer.txt', {
            type: 'text/plain',
            lastModified: 1_700_000_000_000,
          })
        );
        return dt;
      });
      const eightTransfer = await page.evaluateHandle(() => {
        const dt = new DataTransfer();
        for (let i = 1; i <= 8; i += 1) {
          dt.items.add(new File([`item-${i}`], `ghost-${i}.txt`, { type: 'text/plain' }));
        }
        return dt;
      });
      const appendTransfer = await page.evaluateHandle(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(['beta-bytes'], 'beta-drawer.txt', { type: 'text/plain' }));
        dt.items.add(new File(['gamma-bytes'], 'gamma-drawer.txt', { type: 'text/plain' }));
        return dt;
      });
      const duplicateTransfer = await page.evaluateHandle(() => {
        const dt = new DataTransfer();
        dt.items.add(
          new File(['alpha-bytes'], 'alpha-drawer.txt', {
            type: 'text/plain',
            lastModified: 1_700_000_000_000,
          })
        );
        return dt;
      });

      try {
        await tableDropTarget.dispatchEvent('drop', { dataTransfer: initialTransfer });
        const drawer = page.locator('dialog[aria-label="Upload files"][open]');
        await expect(drawer).toBeVisible();
        await expect(drawer).toContainText('alpha-drawer.txt');

        const alphaSelect = drawer.locator('select[aria-label="Select target drive for /alpha-drawer.txt"]');
        await expect(alphaSelect).toBeVisible();
        await expect.poll(() => alphaSelect.inputValue()).not.toBe('');
        const initialAccount = await alphaSelect.inputValue();
        const alternateAccount = await alphaSelect.evaluate((el, current) => {
          const select = el as HTMLSelectElement;
          const match = Array.from(select.options).find(
            (opt) => opt.value && opt.value !== current && !opt.disabled
          );
          if (!match) throw new Error('Expected at least two eligible accounts in UploadDrawer');
          return match.value;
        }, initialAccount);
        await alphaSelect.selectOption(alternateAccount);
        await expect(alphaSelect).toHaveValue(alternateAccount);

        await drawer.dispatchEvent('dragenter', { dataTransfer: eightTransfer });
        await drawer.dispatchEvent('dragover', { dataTransfer: eightTransfer });
        const ghostTray = drawer.locator('[data-upload-ghost-tray="true"]');
        await expect(ghostTray).toBeVisible();
        await expect(ghostTray.locator('[data-upload-ghost-card="true"]')).toHaveCount(8);

        const stagedRow = drawer.locator('[data-upload-row="true"]', { hasText: 'alpha-drawer.txt' });
        const stagedRowBox = await stagedRow.boundingBox();
        const ghostTrayBox = await ghostTray.boundingBox();
        if (!stagedRowBox || !ghostTrayBox) {
          throw new Error('Missing staged row or ghost tray bounding box');
        }
        expect(ghostTrayBox.y).toBeGreaterThanOrEqual(stagedRowBox.y + stagedRowBox.height - 1);

        await drawer.evaluate((el) => {
          for (const type of ['dragenter', 'dragover']) {
            const evt = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(evt, 'dataTransfer', {
              value: {
                types: ['Files'],
                items: [],
                files: [],
                dropEffect: 'none',
                effectAllowed: 'all',
              },
            });
            el.dispatchEvent(evt);
          }
        });
        await expect(ghostTray.locator('[data-upload-ghost-card="true"]')).toHaveCount(1);

        await drawer.dispatchEvent('drop', { dataTransfer: appendTransfer });
        await expect(ghostTray).toBeHidden();
        await expect(drawer).toContainText('alpha-drawer.txt');
        await expect(drawer).toContainText('beta-drawer.txt');
        await expect(drawer).toContainText('gamma-drawer.txt');
        await expect(alphaSelect).toHaveValue(alternateAccount);

        await drawer.dispatchEvent('drop', { dataTransfer: duplicateTransfer });
        await expect(drawer.getByRole('status')).toContainText('1 already staged, skipped');

        await drawer.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(drawer).toBeHidden();
      } finally {
        await initialTransfer.dispose();
        await eightTransfer.dispose();
        await appendTransfer.dispose();
        await duplicateTransfer.dispose();
      }
    });
  });

  test('Sidebar Find accounts... filters accounts without affecting file table or pool metrics, keeps avatar color, clears on Escape, and resets on pool switch', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await withGuardedDemoPage(page, async (guard) => {
      const sidebar = page.locator('aside');
      const findInput = sidebar.getByRole('textbox', { name: 'Find accounts' });
      await expect(findInput).toBeVisible();
      await expect(findInput).toHaveAttribute('placeholder', 'Find accounts...');

      const footerTitle = sidebar.getByText('Pooled storage', { exact: true });
      const searchBox = await findInput.boundingBox();
      const footerBox = await footerTitle.boundingBox();
      if (!searchBox || !footerBox) throw new Error('Missing sidebar search or footer bounds');
      expect(searchBox.y + searchBox.height).toBeLessThanOrEqual(footerBox.y + 2);

      const pooledStatsLocator = footerTitle.locator('..');
      const baselineFooterText = (await pooledStatsLocator.textContent()) ?? '';
      const fileRows = page.locator('[data-file-table-viewport="true"] [role="row"]');
      const baselineRowCount = await fileRows.count();

      const mayoiAvatar = sidebar.locator('[aria-label="Mayoi Hachikuji"]');
      const baselineAvatarBg = await mayoiAvatar.evaluate(
        (el) => getComputedStyle(el).backgroundColor
      );

      await findInput.fill('  mayoi  ');
      await expect(sidebar.getByText('Mayoi Hachikuji', { exact: true })).toBeVisible();
      await expect(sidebar.getByText('Hitagi Senjougahara', { exact: true })).toHaveCount(0);

      const filteredAvatarBg = await mayoiAvatar.evaluate(
        (el) => getComputedStyle(el).backgroundColor
      );
      expect(filteredAvatarBg).toBe(baselineAvatarBg);
      expect(await fileRows.count()).toBe(baselineRowCount);
      expect((await pooledStatsLocator.textContent()) ?? '').toBe(baselineFooterText);

      await findInput.fill('tsubasa.hanekawa');
      await expect(sidebar.getByText('Tsubasa Hanekawa', { exact: true })).toBeVisible();
      await expect(sidebar.getByText('Mayoi Hachikuji', { exact: true })).toHaveCount(0);

      await findInput.fill('zzzz-no-match');
      await expect(sidebar.getByText('No matching accounts', { exact: true })).toBeVisible();
      await expect(findInput).toBeVisible();

      await switchDemoPool(page, '2', guard);
      await expect(findInput).toHaveValue('');
      await expect(sidebar.getByText('Kiss-Shot', { exact: true })).toBeVisible();

      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('button', { name: 'Toggle navigation drawer' }).click();
      const mobileDialog = page.locator('#mobile-sidebar-dialog[open]');
      await expect(mobileDialog).toBeVisible();
      const mobileFind = mobileDialog.getByRole('textbox', { name: 'Find accounts' });
      await mobileFind.fill('kiss');
      await expect(mobileDialog.getByText('Kiss-Shot', { exact: true })).toBeVisible();
      await mobileFind.press('Escape');
      await expect(mobileFind).toHaveValue('');
      await expect(mobileDialog).toBeVisible();
      await mobileFind.press('Escape');
      await expect(mobileDialog).toBeHidden();
    });
  });

  test('Sidebar bulk account mode keeps avatars visible, uses plain Enable/Disable, blocks populated Move pool, moves empty account, and removes account', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1366, height: 768 });
    await withGuardedDemoPage(page, async (guard) => {
      const sidebar = page.locator('aside');
      const sidebarLiveRegion = sidebar.locator('[role="status"][aria-live="polite"][aria-atomic="true"]');
      await expect(sidebarLiveRegion).toHaveCount(1);
      await expect(sidebarLiveRegion).toHaveText('');
      await expect(sidebar.getByRole('button', { name: 'Move pool', exact: true })).toHaveCount(0);
      const selectBtn = sidebar.getByRole('button', { name: 'Select', exact: true });
      await selectBtn.click();
      await expect(sidebar.getByRole('button', { name: 'Done', exact: true })).toHaveCount(1);

      const bulkBar = sidebar.getByRole('region', { name: 'Bulk account actions' });
      const findInput = sidebar.getByRole('textbox', { name: 'Find accounts' });
      await expect(bulkBar).toBeVisible();
      await expect(bulkBar.getByRole('button', { name: 'Done', exact: true })).toHaveCount(0);
      const barBox = await bulkBar.boundingBox();
      const searchBox = await findInput.boundingBox();
      if (!barBox || !searchBox) throw new Error('Missing bulk bar or search bounds');
      expect(barBox.y + barBox.height).toBeLessThanOrEqual(searchBox.y + 2);

      await expect(sidebar.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(1);
      await expect(sidebar.locator('[aria-label="Hitagi Senjougahara"]')).toBeVisible();

      const checkboxes = sidebar.locator('[role="checkbox"]');
      await expect(checkboxes).toHaveCount(5);
      const selectedFileRows = page.locator(
        '[data-file-table-viewport="true"] [role="row"][aria-selected="true"]'
      );
      const baselineSelectedFiles = await selectedFileRows.count();
      await checkboxes.nth(0).focus();
      await expect(checkboxes.nth(0)).toBeFocused();
      await checkboxes.nth(0).press('Control+a');
      await checkboxes.nth(0).press('ArrowDown');
      await expect(selectedFileRows).toHaveCount(baselineSelectedFiles);
      expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('');

      await checkboxes.nth(0).click();
      await checkboxes.nth(2).click({ modifiers: ['Shift'] });
      await expect(bulkBar).toContainText('3 selected');

      await findInput.fill('hitagi');
      await expect(bulkBar).toContainText('3 selected (2 hidden)');
      await findInput.fill('');

      await bulkBar.getByRole('button', { name: 'Disable', exact: true }).click();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await expect(bulkBar).toContainText('3 selected');
      await expect(sidebar.getByText('Disabled', { exact: true })).toHaveCount(3);
      await expect(bulkBar).not.toContainText('Disabled 3');

      await bulkBar.getByRole('button', { name: 'Enable', exact: true }).click();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await expect(sidebar.getByText('Disabled', { exact: true })).toHaveCount(0);
      await expect(bulkBar).not.toContainText('Enabled 3');

      await bulkBar.getByRole('button', { name: 'Select all', exact: true }).click();
      await expect(bulkBar).toContainText('5 selected');

      await bulkBar.getByRole('button', { name: 'Disable', exact: true }).click();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await expect(sidebar.getByText('Disabled', { exact: true })).toHaveCount(5);

      await bulkBar.getByRole('button', { name: 'Enable', exact: true }).click();
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await expect(sidebar.getByText('Disabled', { exact: true })).toHaveCount(0);

      await bulkBar.getByRole('button', { name: 'Remove', exact: true }).click();
      const blockedRemoveModal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
      await expect(blockedRemoveModal).toBeVisible();
      await expect(blockedRemoveModal).toContainText('Remove accounts');
      await expect(blockedRemoveModal).not.toContainText('Checking...');
      await expect(blockedRemoveModal).toContainText(/No other active|Cannot evacuate/i);
      await expect(blockedRemoveModal.getByRole('button', { name: 'Remove 0 accounts', exact: true })).toBeDisabled();
      await blockedRemoveModal.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(blockedRemoveModal).toBeHidden();

      await bulkBar.getByRole('button', { name: 'Deselect all', exact: true }).click();
      await sidebar.getByRole('checkbox', { name: 'Select Hitagi Senjougahara' }).click();
      await sidebar.getByRole('checkbox', { name: 'Select Mayoi Hachikuji' }).click();
      const movePoolBtn = bulkBar.getByRole('button', { name: 'Move pool', exact: true });
      await expect(movePoolBtn).toBeDisabled();
      await expect(movePoolBtn).toHaveAttribute('title', 'Only empty accounts can move pools');

      await switchDemoPool(page, '2', guard);
      const accountCardByName = (name: string) =>
        sidebar
          .locator('div')
          .filter({ has: page.getByText(name, { exact: true }) })
          .filter({ has: page.getByRole('button', { name: 'Remove', exact: true }) })
          .last();
      const emptyPool2Card = accountCardByName('Yotsugi Ononoki');
      const populatedPool2Card = accountCardByName('Kiss-Shot');
      await expect(emptyPool2Card.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(1);
      await expect(populatedPool2Card.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(1);
      await expect(emptyPool2Card.getByRole('button', { name: 'Move pool', exact: true })).toHaveCount(1);
      await expect(populatedPool2Card.getByRole('button', { name: 'Move pool', exact: true })).toHaveCount(0);
      await sidebar.getByRole('button', { name: 'Select', exact: true }).click();
      await sidebar.getByRole('checkbox', { name: 'Select Yotsugi Ononoki' }).click();
      const pool2BulkBar = sidebar.getByRole('region', { name: 'Bulk account actions' });
      await pool2BulkBar.getByRole('button', { name: 'Move pool', exact: true }).click();
      const moveModal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
      await expect(moveModal).toBeVisible();
      await expect(moveModal).toContainText('Move accounts to pool');
      await expect(moveModal).not.toContainText('Checking...');
      const submitMove = moveModal.getByRole('button', { name: 'Move 1 account', exact: true });
      await expect(submitMove).toBeEnabled({ timeout: 10_000 });
      await submitMove.click();
      await expect(moveModal).toBeHidden({ timeout: 15_000 });
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await expect(sidebar.getByText('Yotsugi Ononoki', { exact: true })).toHaveCount(0);

      await switchDemoPool(page, '1', guard);
      await expect(sidebar.getByText('Yotsugi Ononoki', { exact: true })).toBeVisible();

      await sidebar.getByRole('button', { name: 'Select', exact: true }).click();
      await sidebar.getByRole('checkbox', { name: 'Select Yotsugi Ononoki' }).click();
      await sidebar.getByRole('region', { name: 'Bulk account actions' }).getByRole('button', { name: 'Remove', exact: true }).click();
      const removeModal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
      await expect(removeModal).toBeVisible();
      const confirmRemove = removeModal.getByRole('button', { name: 'Remove 1 account', exact: true });
      await expect(confirmRemove).toBeEnabled({ timeout: 10_000 });
      await confirmRemove.click();
      await expect(removeModal).toBeHidden({ timeout: 15_000 });
      await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
      await expect(sidebar.getByText('Yotsugi Ononoki', { exact: true })).toHaveCount(0);
    });
  });

  test('GhostWorkspaceBackdrop matches live shell computed geometry within 1px on desktop and mobile in light and dark modes', async ({
    browser,
  }) => {
    const matrix: ReadonlyArray<{
      label: string;
      viewport: { width: number; height: number };
      hasTouch?: boolean;
      isMobile?: boolean;
      theme: 'light' | 'dark';
      expectedRowHeightPx: number;
      expectedPortalHeightPx: number;
      expectedHeaderHeightPx: number;
      expectedHeaderTracks: number;
      expectDesktopChrome: boolean;
    }> = [
      {
        label: 'desktop-light',
        viewport: { width: 1366, height: 768 },
        theme: 'light',
        expectedRowHeightPx: 36,
        expectedPortalHeightPx: 48,
        expectedHeaderHeightPx: 36,
        expectedHeaderTracks: 7,
        expectDesktopChrome: true,
      },
      {
        label: 'desktop-dark',
        viewport: { width: 1366, height: 768 },
        theme: 'dark',
        expectedRowHeightPx: 36,
        expectedPortalHeightPx: 48,
        expectedHeaderHeightPx: 36,
        expectedHeaderTracks: 7,
        expectDesktopChrome: true,
      },
      {
        label: 'mobile-light',
        viewport: { width: 390, height: 844 },
        theme: 'light',
        expectedRowHeightPx: 64,
        expectedPortalHeightPx: 48,
        expectedHeaderHeightPx: 44,
        expectedHeaderTracks: 5,
        expectDesktopChrome: false,
      },
      {
        label: 'mobile-dark',
        viewport: { width: 390, height: 844 },
        theme: 'dark',
        expectedRowHeightPx: 64,
        expectedPortalHeightPx: 48,
        expectedHeaderHeightPx: 44,
        expectedHeaderTracks: 5,
        expectDesktopChrome: false,
      },
      {
        label: 'coarse-mobile-light',
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
        theme: 'light',
        expectedRowHeightPx: 64,
        expectedPortalHeightPx: 53,
        expectedHeaderHeightPx: 44,
        expectedHeaderTracks: 5,
        expectDesktopChrome: false,
      },
      {
        label: 'coarse-mobile-wrapped-light',
        viewport: { width: 375, height: 667 },
        hasTouch: true,
        isMobile: true,
        theme: 'light',
        expectedRowHeightPx: 64,
        expectedPortalHeightPx: 53,
        expectedHeaderHeightPx: 84,
        expectedHeaderTracks: 3,
        expectDesktopChrome: false,
      },
    ];

    interface GatedDemoWindow extends Window {
      __releaseDemoHydrationGate?: () => void;
    }

    for (const entry of matrix) {
      const ctx = await createIsolatedContext(browser, {
        viewport: entry.viewport,
        hasTouch: entry.hasTouch,
        isMobile: entry.isMobile,
      });
      try {
        await ctx.addInitScript((chosenTheme: 'light' | 'dark') => {
          if (window.location.origin !== 'null') {
            window.localStorage.setItem('tsubasa-demo-theme-choice', chosenTheme);
          }

          const nativeOpen = window.indexedDB.open.bind(window.indexedDB);
          let released = false;
          const deferredOpens: Array<() => void> = [];

          (window as GatedDemoWindow).__releaseDemoHydrationGate = () => {
            if (released) return;
            released = true;
            while (deferredOpens.length > 0) {
              deferredOpens.shift()?.();
            }
          };

          window.indexedDB.open = ((name: string, version?: number): IDBOpenDBRequest => {
            if (released || name !== 'tsubasa-demo-v1') {
              return version === undefined ? nativeOpen(name) : nativeOpen(name, version);
            }

            let onupgradeneeded: IDBOpenDBRequest['onupgradeneeded'] = null;
            let onsuccess: IDBOpenDBRequest['onsuccess'] = null;
            let onerror: IDBOpenDBRequest['onerror'] = null;
            let onblocked: IDBOpenDBRequest['onblocked'] = null;
            let realReq: IDBOpenDBRequest | null = null;

            const proxyReq = {
              get result() {
                return realReq!.result;
              },
              get error() {
                return realReq ? realReq.error : null;
              },
              get onupgradeneeded() {
                return onupgradeneeded;
              },
              set onupgradeneeded(fn: IDBOpenDBRequest['onupgradeneeded']) {
                onupgradeneeded = fn;
                if (realReq) realReq.onupgradeneeded = fn;
              },
              get onsuccess() {
                return onsuccess;
              },
              set onsuccess(fn: IDBOpenDBRequest['onsuccess']) {
                onsuccess = fn;
                if (realReq) realReq.onsuccess = fn;
              },
              get onerror() {
                return onerror;
              },
              set onerror(fn: IDBOpenDBRequest['onerror']) {
                onerror = fn;
                if (realReq) realReq.onerror = fn;
              },
              get onblocked() {
                return onblocked;
              },
              set onblocked(fn: IDBOpenDBRequest['onblocked']) {
                onblocked = fn;
                if (realReq) realReq.onblocked = fn;
              },
            } as unknown as IDBOpenDBRequest;

            deferredOpens.push(() => {
              realReq = version === undefined ? nativeOpen(name) : nativeOpen(name, version);
              realReq.onupgradeneeded = onupgradeneeded;
              realReq.onsuccess = onsuccess;
              realReq.onerror = onerror;
              realReq.onblocked = onblocked;
            });

            return proxyReq;
          }) as typeof window.indexedDB.open;
        }, entry.theme);

        const page = await ctx.newPage();
        await withGuardedDemoPage(
          page,
          async (guard) => {
            const releaseGate = async () => {
              await page
                .evaluate(() => {
                  (window as GatedDemoWindow).__releaseDemoHydrationGate?.();
                })
                .catch(() => {});
            };

            try {
              await guard.race(page.goto(requirePreviewUrl(), { waitUntil: 'domcontentloaded' }));
              await guard.race(
                page
                  .locator('[aria-label="Loading workspace"] > div[aria-hidden="true"]')
                  .waitFor({ state: 'visible', timeout: 15_000 })
              );
              await guard.race(
                page.evaluate(async () => {
                  if (document.fonts && document.fonts.ready) {
                    await document.fonts.ready;
                  }
                })
              );

              const ghost = await measureShellGeometry(page, 'ghost');

              await releaseGate();
              await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

              const live = await measureShellGeometry(page, 'live');

              assertGeometryParity(ghost, live, {
                tolerancePx: 1,
                requireGhostPointerEventsNone: true,
                expectedRowHeightPx: entry.expectedRowHeightPx,
              });

              expect(live.theme).toBe(entry.theme);
              expect(Math.abs(live.headerHeight - 56)).toBeLessThanOrEqual(1);
              expect(Math.abs(live.actionPortalHeight - entry.expectedPortalHeightPx)).toBeLessThanOrEqual(1);
              expect(live.tableHeaderVisible).toBe(true);
              expect(Math.abs(live.tableHeaderHeight - entry.expectedHeaderHeightPx)).toBeLessThanOrEqual(1);
              expect(live.tableHeaderTracksPx.length).toBe(entry.expectedHeaderTracks);
              await expect(page.getByRole('button', { name: 'Open folder', exact: true })).toHaveCount(0);
              if (entry.expectDesktopChrome) {
                expect(live.sidebarVisible).toBe(true);
                expect(Math.abs(live.sidebarWidth - 280)).toBeLessThanOrEqual(1);
                expect(live.ditherVisible).toBe(true);
                expect(Math.abs(live.ditherWidth - 6)).toBeLessThanOrEqual(1);
              } else {
                expect(live.sidebarVisible).toBe(false);
                expect(live.ditherVisible).toBe(false);
              }
            } finally {
              await releaseGate();
            }
          },
          { skipGoto: true }
        );
      } finally {
        await ctx.close();
      }
    }
  });

  test('mobile Header single toggle, wrapped ActionPortal, full-viewport Sidebar at 390x540 & 360x640, and RedactedEmail touch behavior', async ({
    browser,
  }) => {
    const ctx = await createIsolatedContext(browser, {
      viewport: { width: 1366, height: 768 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      await ctx.addInitScript(() => {
        if (window.location.origin !== 'null') {
          window.localStorage.setItem('tsubasa-demo-theme-choice', 'auto');
        }
      });
      const page = await ctx.newPage();
      await withGuardedDemoPage(page, async (guard) => {
        await expect(page.getByRole('group', { name: 'Theme mode' })).toBeVisible();

        await page.setViewportSize({ width: 320, height: 568 });
        await expect(page.getByRole('group', { name: 'Theme mode' })).toBeHidden();
        const narrowToggle = page.locator(
          'header button[aria-label="Switch to light theme"], header button[aria-label="Switch to dark theme"]'
        );
        await expect(narrowToggle).toBeVisible();
        expect(await page.evaluate(() => window.localStorage.getItem('tsubasa-demo-theme-choice'))).toBe('auto');
        const overflow320 = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(overflow320.scrollWidth).toBeLessThanOrEqual(overflow320.clientWidth);

        await page.setViewportSize({ width: 1366, height: 768 });
        await expect(page.getByRole('button', { name: 'Auto mode' })).toHaveAttribute('aria-pressed', 'true');
        expect(await page.evaluate(() => window.localStorage.getItem('tsubasa-demo-theme-choice'))).toBe('auto');

        await page.setViewportSize({ width: 360, height: 640 });
        const beforeTheme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
        const expectedNextTheme = beforeTheme === 'dark' ? 'light' : 'dark';
        await narrowToggle.click();
        await page.waitForFunction(
          (expected: string) => document.documentElement.getAttribute('data-theme') === expected,
          expectedNextTheme
        );
        expect(await page.evaluate(() => window.localStorage.getItem('tsubasa-demo-theme-choice'))).toBe(
          expectedNextTheme
        );

        const measureNarrowPortalStack = async (viewportWidth: number, expectClipboard: boolean, expectSelection: boolean) => {
          return page.evaluate(
            ({ vw, needClipboard, needSelection }) => {
              const bar = document.querySelector<HTMLElement>('[data-action-portal-bar="true"]');
              if (!bar) throw new Error('Primary ActionPortal bar missing');
              const summaryBanner = document.querySelector<HTMLElement>(
                '[data-action-portal-banner="selection-summary"]'
              );
              const actionsBanner = document.querySelector<HTMLElement>(
                '[data-action-portal-banner="selection-actions"]'
              );
              const clipboardBanner = document.querySelector<HTMLElement>(
                '[data-action-portal-banner="clipboard"]'
              );

              if (needSelection && (!summaryBanner || !actionsBanner)) {
                throw new Error('Expected selection-summary and selection-actions banners');
              }
              if (!needSelection && (summaryBanner || actionsBanner)) {
                throw new Error('Selection banners should be unmounted when nothing is selected');
              }
              if (needClipboard && !clipboardBanner) {
                throw new Error('Expected clipboard banner');
              }

              const stack = [bar, summaryBanner, actionsBanner, clipboardBanner].filter(
                (el): el is HTMLElement => Boolean(el)
              );

              let overlapCount = 0;
              let clippedCount = 0;
              let horizontalOverflowCount = 0;
              for (let i = 0; i < stack.length; i += 1) {
                const container = stack[i];
                const rect = container.getBoundingClientRect();
                if (container.scrollWidth > container.clientWidth + 1 || rect.right > vw + 1) {
                  horizontalOverflowCount += 1;
                }
                if (i > 0) {
                  const prevRect = stack[i - 1].getBoundingClientRect();
                  if (rect.top < prevRect.bottom - 1) {
                    overlapCount += 1;
                  }
                }
                const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
                  (btn) => getComputedStyle(btn).display !== 'none' && btn.getBoundingClientRect().width > 0
                );
                for (const btn of buttons) {
                  const r = btn.getBoundingClientRect();
                  if (
                    r.top < rect.top - 1 ||
                    r.bottom > rect.bottom + 1 ||
                    r.left < rect.left - 1 ||
                    r.right > rect.right + 1
                  ) {
                    clippedCount += 1;
                  }
                }
              }

              const syncBtn = bar.querySelector<HTMLButtonElement>('button[aria-label="Fetch Drive changes"]');
              const syncLabel = syncBtn?.querySelector<HTMLElement>('[data-compact-label="true"]');
              const clearInBar = Boolean(bar.querySelector('button[aria-label="Clear selection"]'));
              const clearInSummary = Boolean(
                summaryBanner?.querySelector('button[aria-label="Clear selection"]')
              );
              const pasteBtn = clipboardBanner?.querySelector<HTMLButtonElement>('button[aria-label^="Paste "]');

              return {
                barOverflowX: getComputedStyle(bar).overflowX,
                syncLabelDisplay: syncLabel ? getComputedStyle(syncLabel).display : 'missing',
                clearInBar,
                clearInSummary,
                pasteText: pasteBtn?.textContent?.trim() ?? null,
                overlapCount,
                clippedCount,
                horizontalOverflowCount,
              };
            },
            { vw: viewportWidth, needClipboard: expectClipboard, needSelection: expectSelection }
          );
        };

        await page.setViewportSize({ width: 390, height: 844 });
        await page
          .locator('[data-file-table-viewport="true"] [role="row"][aria-rowindex="2"]')
          .getByRole('checkbox')
          .click();
        await expect(page.locator('[data-action-portal-banner="selection-summary"]')).toBeVisible();
        await expect(page.locator('[data-action-portal-banner="selection-actions"]')).toBeVisible();

        const stack390Selected = await measureNarrowPortalStack(390, false, true);
        expect(stack390Selected.barOverflowX).not.toBe('auto');
        expect(stack390Selected.syncLabelDisplay).toBe('none');
        expect(stack390Selected.clearInBar).toBe(false);
        expect(stack390Selected.clearInSummary).toBe(true);
        expect(stack390Selected.overlapCount).toBe(0);
        expect(stack390Selected.clippedCount).toBe(0);
        expect(stack390Selected.horizontalOverflowCount).toBe(0);

        await page
          .locator('[data-action-portal-banner="selection-actions"]')
          .getByRole('button', { name: 'Cut selected items' })
          .click();
        await expect(page.locator('[data-action-portal-banner="clipboard"]')).toBeVisible();

        const stack390WithClipboard = await measureNarrowPortalStack(390, true, true);
        expect(stack390WithClipboard.pasteText).toBe('Paste (1)');
        expect(stack390WithClipboard.overlapCount).toBe(0);
        expect(stack390WithClipboard.clippedCount).toBe(0);
        expect(stack390WithClipboard.horizontalOverflowCount).toBe(0);

        await page.setViewportSize({ width: 320, height: 568 });
        const stack320WithClipboard = await measureNarrowPortalStack(320, true, true);
        expect(stack320WithClipboard.pasteText).toBe('Paste (1)');
        expect(stack320WithClipboard.clearInSummary).toBe(true);
        expect(stack320WithClipboard.overlapCount).toBe(0);
        expect(stack320WithClipboard.clippedCount).toBe(0);
        expect(stack320WithClipboard.horizontalOverflowCount).toBe(0);

        await page
          .locator('[data-action-portal-banner="selection-summary"]')
          .getByRole('button', { name: 'Clear selection' })
          .click();
        await expect(page.locator('[data-action-portal-banner="selection-summary"]')).toHaveCount(0);
        await expect(page.locator('[data-action-portal-banner="clipboard"]')).toBeVisible();

        const stack320ClipboardOnly = await measureNarrowPortalStack(320, true, false);
        expect(stack320ClipboardOnly.pasteText).toBe('Paste (1)');
        expect(stack320ClipboardOnly.overlapCount).toBe(0);
        expect(stack320ClipboardOnly.clippedCount).toBe(0);
        expect(stack320ClipboardOnly.horizontalOverflowCount).toBe(0);

        await page.setViewportSize({ width: 390, height: 540 });
        await page.getByRole('button', { name: 'Toggle navigation drawer' }).click();
        const mobileSidebar = page.locator('#mobile-sidebar-dialog[open]');
        await expect(mobileSidebar).toBeVisible();

        const sidebarMetrics = await mobileSidebar.evaluate((dialog) => {
          const rect = dialog.getBoundingClientRect();
          const aside = dialog.querySelector<HTMLElement>('aside');
          const scroller = aside?.querySelector<HTMLElement>(':scope > div[tabindex="-1"]') ?? null;
          const searchInput = dialog.querySelector<HTMLInputElement>('input[aria-label="Find accounts"]');
          const closeBtn = dialog.querySelector<HTMLButtonElement>(
            'button[aria-label="Close navigation drawer"]'
          );
          const poolSelect = dialog.querySelector<HTMLSelectElement>(
            'select[aria-label="Select active storage pool"]'
          );
          const navBtn = dialog.querySelector<HTMLButtonElement>('nav[aria-label="Main Navigation"] button');
          const accountFilterBtns = Array.from(
            dialog.querySelectorAll<HTMLElement>('button[aria-label^="Filter files on"]')
          );
          const firstAccount = accountFilterBtns[0];
          const lastAccount = accountFilterBtns[accountFilterBtns.length - 1];
          const footerTitle = Array.from(dialog.querySelectorAll<HTMLElement>('div')).find(
            (el) => el.textContent?.trim() === 'Pooled storage'
          );
          const footer = footerTitle?.parentElement?.parentElement ?? null;
          if (!aside || !scroller || !searchInput || !closeBtn || !poolSelect || !navBtn || !firstAccount || !lastAccount || !footer) {
            throw new Error('Missing expected mobile sidebar controls');
          }
          const scrollerRect = scroller.getBoundingClientRect();
          const searchRect = searchInput.getBoundingClientRect();
          const footerRectBefore = footer.getBoundingClientRect();
          const card = firstAccount.closest('div')?.parentElement?.parentElement?.parentElement;
          const cardRect = card?.getBoundingClientRect();

          scroller.scrollTop = scroller.scrollHeight;
          const scrolledTop = scroller.scrollTop;
          const lastAccountRect = lastAccount.getBoundingClientRect();
          const footerRectAfter = footer.getBoundingClientRect();
          scroller.scrollTop = 0;

          return {
            width: rect.width,
            height: rect.height,
            asideBorderRightWidth: getComputedStyle(aside).borderRightWidth,
            closeHeight: closeBtn.getBoundingClientRect().height,
            selectHeight: poolSelect.getBoundingClientRect().height,
            selectFontPx: Number.parseFloat(getComputedStyle(poolSelect).fontSize),
            navHeight: navBtn.getBoundingClientRect().height,
            cardVisibleInViewport: Boolean(cardRect && cardRect.top < scrollerRect.bottom && cardRect.bottom > scrollerRect.top),
            footerInsideScroller: scroller.contains(footer),
            footerBelowSearch: footerRectBefore.top >= searchRect.bottom - 1,
            footerBottomDelta: Math.abs(footerRectBefore.bottom - rect.bottom),
            footerMovedOnScroll:
              Math.abs(footerRectAfter.top - footerRectBefore.top) > 1 ||
              Math.abs(footerRectAfter.bottom - footerRectBefore.bottom) > 1,
            scrollerHeight: scrollerRect.height,
            scrollerCanScroll: scroller.scrollHeight > scroller.clientHeight && scrolledTop > 0,
            lastAccountReachable:
              lastAccountRect.top >= scrollerRect.top - 1 &&
              lastAccountRect.bottom <= scrollerRect.bottom + 1,
          };
        });
        expect(Math.abs(sidebarMetrics.width - 390)).toBeLessThanOrEqual(1);
        expect(Math.abs(sidebarMetrics.height - 540)).toBeLessThanOrEqual(1);
        expect(sidebarMetrics.asideBorderRightWidth).toBe('0px');
        expect(sidebarMetrics.closeHeight).toBeGreaterThanOrEqual(44);
        expect(sidebarMetrics.selectHeight).toBeGreaterThanOrEqual(44);
        expect(sidebarMetrics.selectFontPx).toBeGreaterThanOrEqual(16);
        expect(sidebarMetrics.navHeight).toBeGreaterThanOrEqual(44);
        expect(sidebarMetrics.cardVisibleInViewport).toBe(true);
        expect(sidebarMetrics.footerInsideScroller).toBe(false);
        expect(sidebarMetrics.footerBelowSearch).toBe(true);
        expect(sidebarMetrics.footerBottomDelta).toBeLessThanOrEqual(1);
        expect(sidebarMetrics.footerMovedOnScroll).toBe(false);
        expect(sidebarMetrics.scrollerHeight).toBeGreaterThan(100);
        expect(sidebarMetrics.scrollerCanScroll).toBe(true);
        expect(sidebarMetrics.lastAccountReachable).toBe(true);

        const redactedSpan = mobileSidebar
          .locator('span:not(:has(span))', { hasText: /•+.*@/ })
          .first();
        await expect(redactedSpan).toBeVisible();
        const maskedText = await redactedSpan.textContent();
        await redactedSpan.evaluate((el) => {
          el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }));
        });
        expect(await redactedSpan.textContent()).toBe(maskedText);
        await redactedSpan.hover();
        expect(await redactedSpan.textContent()).not.toBe(maskedText);
        await page.mouse.move(0, 0);
        expect(await redactedSpan.textContent()).toBe(maskedText);

        await mobileSidebar.getByRole('button', { name: 'Select', exact: true }).click();
        await expect(mobileSidebar.getByRole('region', { name: 'Bulk account actions' })).toBeVisible();
        await expect(mobileSidebar.getByRole('checkbox', { name: /^Select / }).first()).toBeVisible();
        await mobileSidebar.getByRole('button', { name: 'Done', exact: true }).click();

        await mobileSidebar.getByRole('button', { name: 'Close navigation drawer' }).click();
        await expect(mobileSidebar).toBeHidden();

        await page.setViewportSize({ width: 1366, height: 768 });
        await switchDemoPool(page, '2', guard);
        const firstRow = page.locator('[data-file-table-viewport="true"] [role="row"][aria-rowindex="2"]');
        await firstRow.getByRole('button', { name: /^Share / }).click();
        const shareModal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
        await expect(shareModal).toBeVisible();
        await shareModal.getByRole('button', { name: 'Auto-select' }).click();
        await shareModal.getByRole('button', { name: 'Share', exact: true }).click();
        await expect(shareModal).toContainText('Share links ready', { timeout: 15_000 });
        await expect(shareModal).toHaveAttribute('closedby', 'any', { timeout: 15_000 });
        await shareModal.getByRole('button', { name: 'Done' }).click();
        await expect(shareModal).toBeHidden();

        await switchDemoPool(page, '1000000', guard);
        await page.setViewportSize({ width: 360, height: 640 });
        await expect(page.getByRole('button', { name: 'Clear share pool' })).toBeVisible();
        await expect(
          page.locator('button[aria-label="Clear share pool"] [data-compact-label="true"]')
        ).toBeHidden();
      });
    } finally {
      await ctx.close();
    }
  });

  test('mobile overlays enforce fullscreen drawers/modals vs compact centered modals and ExternalChangesDrawer survives 768px resize', async ({
    browser,
  }) => {
    const ctx = await createIsolatedContext(browser, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const page = await ctx.newPage();
      await withGuardedDemoPage(page, async () => {
        await page.getByRole('button', { name: 'New folder' }).click();
        const compactModal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
        await expect(compactModal).toBeVisible();
        const compactBox = await compactModal.boundingBox();
        expect(compactBox).not.toBeNull();
        expect(compactBox!.width).toBeLessThanOrEqual(390 - 20);
        expect(compactBox!.height).toBeLessThan(844);
        await compactModal.getByRole('button', { name: 'Cancel' }).click();
        await expect(compactModal).toBeHidden();

        const firstFile = page.locator('[data-file-table-viewport="true"] [role="row"]', {
          hasText: 'Welcome to Tsubasa~.txt',
        });
        await firstFile.getByRole('button', { name: /^Share / }).click();
        const fullscreenModal = page.locator(
          'dialog[data-tsubasa-dialog="modal"][data-mobile-fullscreen="true"][open]'
        );
        await expect(fullscreenModal).toBeVisible();
        const fullModalBox = await fullscreenModal.boundingBox();
        const fullModalSurfaceBox = await fullscreenModal.locator(':scope > div').boundingBox();
        expect(fullModalBox).not.toBeNull();
        expect(fullModalSurfaceBox).not.toBeNull();
        expect(Math.abs(fullModalBox!.width - 390)).toBeLessThanOrEqual(1);
        expect(Math.abs(fullModalBox!.height - 844)).toBeLessThanOrEqual(1);
        expect(Math.abs(fullModalSurfaceBox!.width - 390)).toBeLessThanOrEqual(1);
        expect(Math.abs(fullModalSurfaceBox!.height - 844)).toBeLessThanOrEqual(1);
        await fullscreenModal.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(fullscreenModal).toBeHidden();

        const fileInput = page.locator('input[type="file"][multiple]:not([webkitdirectory])');
        await fileInput.setInputFiles([
          { name: 'mobile-sheet.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
        ]);
        const uploadDrawer = page.locator('dialog[data-tsubasa-dialog="drawer-sheet"][open]');
        await expect(uploadDrawer).toBeVisible();
        const uploadBox = await uploadDrawer.boundingBox();
        expect(uploadBox).not.toBeNull();
        expect(Math.abs(uploadBox!.width - 390)).toBeLessThanOrEqual(1);
        expect(Math.abs(uploadBox!.height - 844)).toBeLessThanOrEqual(1);
        await uploadDrawer.getByRole('button', { name: 'Close upload drawer' }).click();
        await expect(uploadDrawer).toBeHidden();

        await page.getByRole('button', { name: 'Toggle navigation drawer' }).click();
        const mobileSidebar = page.locator('#mobile-sidebar-dialog[open]');
        await expect(mobileSidebar).toBeVisible();
        await mobileSidebar.getByRole('button', { name: 'Changes', exact: true }).first().click();

        const changesDrawer = page.locator('dialog[aria-label="External modifications"][open]');
        await expect(changesDrawer).toBeVisible();
        const changesMobileBox = await changesDrawer.boundingBox();
        expect(changesMobileBox).not.toBeNull();
        expect(Math.abs(changesMobileBox!.width - 390)).toBeLessThanOrEqual(1);
        expect(Math.abs(changesMobileBox!.height - 844)).toBeLessThanOrEqual(1);

        await page.setViewportSize({ width: 1024, height: 768 });
        await expect(changesDrawer).toBeVisible();
        await expect(page.locator('#mobile-sidebar-dialog[open]')).toHaveCount(0);
        const changesDesktopBox = await changesDrawer.boundingBox();
        expect(changesDesktopBox).not.toBeNull();
        expect(Math.abs(changesDesktopBox!.width - 460)).toBeLessThanOrEqual(1);

        await page.setViewportSize({ width: 390, height: 844 });
        await expect(changesDrawer).toBeVisible();
        await changesDrawer.getByRole('button', { name: 'Close drawer' }).click();
        await expect(changesDrawer).toBeHidden();
      });
    } finally {
      await ctx.close();
    }

    const narrowFineCtx = await createIsolatedContext(browser, {
      viewport: { width: 600, height: 768 },
      hasTouch: false,
      isMobile: false,
    });
    try {
      const page = await narrowFineCtx.newPage();
      await withGuardedDemoPage(page, async () => {
        await page.getByRole('button', { name: 'Toggle navigation drawer' }).click();
        const fineSidebar = page.locator('#mobile-sidebar-dialog[open]');
        await expect(fineSidebar).toBeVisible();
        const fineSidebarMetrics = await fineSidebar.evaluate((dialog) => {
          const rect = dialog.getBoundingClientRect();
          const aside = dialog.querySelector<HTMLElement>('aside');
          if (!aside) throw new Error('Missing sidebar aside');
          return {
            left: rect.left,
            width: rect.width,
            height: rect.height,
            borderRightWidth: getComputedStyle(aside).borderRightWidth,
          };
        });
        expect(fineSidebarMetrics.left).toBeLessThanOrEqual(1);
        expect(Math.abs(fineSidebarMetrics.width - 300)).toBeLessThanOrEqual(1);
        expect(fineSidebarMetrics.width).toBeLessThanOrEqual(600 * 0.85 + 1);
        expect(fineSidebarMetrics.borderRightWidth).toBe('1px');

        await page.mouse.click(480, 300);
        await expect(fineSidebar).toBeHidden();

        const firstFile = page.locator('[data-file-table-viewport="true"] [role="row"]', {
          hasText: 'Welcome to Tsubasa~.txt',
        });
        await firstFile.getByRole('button', { name: /^Share / }).click();
        const shareModal = page.locator(
          'dialog[data-tsubasa-dialog="modal"][data-mobile-fullscreen="true"][open]'
        );
        await expect(shareModal).toBeVisible();
        const shareModalMetrics = await shareModal.evaluate((dialog) => {
          const rect = dialog.getBoundingClientRect();
          const surface = dialog.firstElementChild as HTMLElement | null;
          if (!surface) throw new Error('Missing modal surface');
          return {
            width: rect.width,
            height: rect.height,
            borderRadius: getComputedStyle(surface).borderRadius,
          };
        });
        expect(shareModalMetrics.width).toBeLessThan(600);
        expect(shareModalMetrics.height).toBeLessThan(768);
        expect(shareModalMetrics.borderRadius).not.toBe('0px');
        await shareModal.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(shareModal).toBeHidden();

        const fileInput = page.locator('input[type="file"][multiple]:not([webkitdirectory])');
        await fileInput.setInputFiles([
          { name: 'fine-sheet.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') },
        ]);
        const uploadDrawer = page.locator('dialog[data-tsubasa-dialog="drawer-sheet"][open]');
        await expect(uploadDrawer).toBeVisible();
        const uploadFineBox = await uploadDrawer.boundingBox();
        expect(uploadFineBox).not.toBeNull();
        expect(Math.abs(uploadFineBox!.width - 600)).toBeLessThanOrEqual(1);
        expect(uploadFineBox!.y).toBeLessThanOrEqual(1);
        expect(uploadFineBox!.height).toBeLessThanOrEqual(768 * 0.92 + 1);
        expect(uploadFineBox!.height).toBeLessThan(768);
        await uploadDrawer.getByRole('button', { name: 'Close upload drawer' }).click();
        await expect(uploadDrawer).toBeHidden();
      });
    } finally {
      await narrowFineCtx.close();
    }
  });

  test('pointer-tied touch gestures (short tap, hold-to-select, synthetic DnD, cancellations) and useTapActivation work without regressing desktop mouse', async ({
    browser,
  }) => {
    const touchCtx = await createIsolatedContext(browser, {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      const page = await touchCtx.newPage();
      await withGuardedDemoPage(page, async (guard) => {
        const dispatchTouch = async (
          locator: Locator,
          type: 'pointerdown' | 'pointermove' | 'pointerup',
          opts: { pointerId: number; x?: number; y?: number; onWindow?: boolean }
        ) => {
          const box = await locator.boundingBox();
          if (!box) throw new Error('Target element has no bounding box');
          const clientX = opts.x ?? box.x + Math.min(box.width, 200) / 2;
          const clientY = opts.y ?? box.y + box.height / 2;
          await locator.evaluate(
            (el, args) => {
              const target = args.onWindow ? window : el;
              target.dispatchEvent(
                new PointerEvent(args.type, {
                  bubbles: true,
                  cancelable: true,
                  isPrimary: true,
                  button: 0,
                  pointerId: args.pointerId,
                  pointerType: 'touch',
                  clientX: args.clientX,
                  clientY: args.clientY,
                })
              );
            },
            { type, pointerId: opts.pointerId, clientX, clientY, onWindow: Boolean(opts.onWindow) }
          );
          return { clientX, clientY };
        };

        const assertCenteredDropStrip = async (viewportWidth: number, viewportTopBeforeDrag: number) => {
          const metrics = await page.evaluate((vw) => {
            const bar = document.querySelector<HTMLElement>('[data-action-portal-bar="true"]');
            const strip = document.querySelector<HTMLElement>('[data-touch-drop-strip="true"]');
            const viewport = document.querySelector<HTMLElement>('[data-file-table-viewport="true"]');
            if (!bar || !strip || !viewport) {
              throw new Error('Missing bar, touch drop strip, or file table viewport');
            }
            const barRect = bar.getBoundingClientRect();
            const stripRect = strip.getBoundingClientRect();
            const viewportRect = viewport.getBoundingClientRect();
            const chips = Array.from(
              strip.querySelectorAll<HTMLElement>('[data-drop-path], [data-drop-trash="true"]')
            ).map((el) => el.getBoundingClientRect());
            if (chips.length === 0) {
              throw new Error('Touch drop strip has no drop targets');
            }
            const chipsLeft = Math.min(...chips.map((r) => r.left));
            const chipsRight = Math.max(...chips.map((r) => r.right));
            return {
              vw,
              barBottom: barRect.bottom,
              stripLeft: stripRect.left,
              stripRight: stripRect.right,
              stripTop: stripRect.top,
              stripHeight: stripRect.height,
              chipsLeft,
              chipsRight,
              chipsCenter: (chipsLeft + chipsRight) / 2,
              viewportTop: viewportRect.top,
            };
          }, viewportWidth);

          expect(metrics.stripLeft).toBeLessThanOrEqual(1);
          expect(metrics.stripRight).toBeGreaterThanOrEqual(viewportWidth - 1);
          expect(Math.abs(metrics.stripTop - metrics.barBottom)).toBeLessThanOrEqual(1);
          expect(metrics.stripHeight).toBeGreaterThanOrEqual(56);
          expect(metrics.chipsLeft).toBeGreaterThanOrEqual(0);
          expect(metrics.chipsRight).toBeLessThanOrEqual(viewportWidth);
          expect(Math.abs(metrics.chipsCenter - viewportWidth / 2)).toBeLessThanOrEqual(2);
          expect(Math.abs(metrics.viewportTop - viewportTopBeforeDrag)).toBeLessThanOrEqual(1);
        };

        const firstFolderRow = page
          .locator('[data-file-table-viewport="true"] [role="row"] [data-item-kind="folder"]')
          .first();
        const folderName = (await firstFolderRow.locator('[role="gridcell"]').nth(1).innerText()).trim();
        expect(folderName.length).toBeGreaterThan(0);

        const rowTapTimeline = await firstFolderRow.evaluate(
          (el, expectedFolderName) =>
            new Promise<{ events: string[]; navigatedAtRelease: boolean }>((resolve, reject) => {
              const events: string[] = [];
              let navigatedAtRelease = false;
              const breadcrumb = document.querySelector('nav[aria-label="Breadcrumb"]');
              if (!breadcrumb) {
                reject(new Error('Breadcrumb nav missing'));
                return;
              }
              const timeout = window.setTimeout(() => {
                observer.disconnect();
                reject(
                  new Error(
                    `Timed out waiting for 2-phase folder tap (events=${JSON.stringify(events)}, breadcrumb=${breadcrumb.textContent})`
                  )
                );
              }, 3000);
              const finish = () => {
                window.clearTimeout(timeout);
                observer.disconnect();
                resolve({ events, navigatedAtRelease });
              };
              const checkBreadcrumb = () => {
                if ((breadcrumb.textContent ?? '').includes(expectedFolderName)) {
                  if (events[events.length - 1] !== 'navigated') {
                    events.push('navigated');
                  }
                  finish();
                }
              };
              const observer = new MutationObserver(() => {
                const pressed = el.getAttribute('data-pressed');
                if (pressed === 'true' && !events.includes('pressed')) {
                  events.push('pressed');
                } else if (pressed === null && events.includes('pressed') && !events.includes('released')) {
                  navigatedAtRelease = (breadcrumb.textContent ?? '').includes(expectedFolderName);
                  events.push('released');
                }
                checkBreadcrumb();
              });
              observer.observe(el, { attributes: true, attributeFilter: ['data-pressed'] });
              observer.observe(breadcrumb, { childList: true, subtree: true, characterData: true });

              const rect = el.getBoundingClientRect();
              const x = rect.left + Math.min(rect.width, 200) / 2;
              const y = rect.top + rect.height / 2;
              el.dispatchEvent(
                new PointerEvent('pointerdown', {
                  bubbles: true,
                  cancelable: true,
                  isPrimary: true,
                  button: 0,
                  pointerId: 1,
                  pointerType: 'touch',
                  clientX: x,
                  clientY: y,
                })
              );
              if (el.getAttribute('data-pressed') === 'true' && !events.includes('pressed')) {
                events.push('pressed');
              }
              window.dispatchEvent(
                new PointerEvent('pointerup', {
                  bubbles: true,
                  cancelable: true,
                  isPrimary: true,
                  button: 0,
                  pointerId: 1,
                  pointerType: 'touch',
                  clientX: x,
                  clientY: y,
                })
              );
            }),
          folderName
        );
        expect(rowTapTimeline.events).toEqual(['pressed', 'released', 'navigated']);
        expect(rowTapTimeline.navigatedAtRelease).toBe(false);
        await expect(page.locator('nav[aria-label="Breadcrumb"]')).toContainText(folderName);
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

        const parentRow = page.locator('[data-file-table-viewport="true"] [data-item-kind="parent"]');
        await expect(parentRow).toBeVisible();
        await dispatchTouch(parentRow, 'pointerdown', { pointerId: 2 });
        await dispatchTouch(parentRow, 'pointerup', { pointerId: 2, onWindow: true });
        await expect(page.locator('[data-file-table-viewport="true"] [data-item-kind="parent"]')).toHaveCount(0);
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

        const fileRow = page
          .locator('[data-file-table-viewport="true"] [role="row"]', {
            hasText: 'Welcome to Tsubasa~.txt',
          })
          .locator('[data-row="true"]');
        let fileTapDownloads = 0;
        const onDemoDownload = () => {
          fileTapDownloads += 1;
        };
        page.on('download', onDemoDownload);
        try {
          const fileShortTap = await fileRow.evaluate(
            (el) =>
              new Promise<{ pressedOnDown: string | null; releasedAfterTap: boolean }>((resolve, reject) => {
                let released = false;
                const timeout = window.setTimeout(() => {
                  observer.disconnect();
                  reject(new Error('Timed out waiting for file short tap press-out'));
                }, 2000);
                const observer = new MutationObserver(() => {
                  if (el.getAttribute('data-pressed') === null) {
                    released = true;
                    window.clearTimeout(timeout);
                    observer.disconnect();
                    resolve({ pressedOnDown, releasedAfterTap: released });
                  }
                });
                observer.observe(el, { attributes: true, attributeFilter: ['data-pressed'] });
                const rect = el.getBoundingClientRect();
                const x = rect.left + Math.min(rect.width, 200) / 2;
                const y = rect.top + rect.height / 2;
                el.dispatchEvent(
                  new PointerEvent('pointerdown', {
                    bubbles: true,
                    cancelable: true,
                    isPrimary: true,
                    button: 0,
                    pointerId: 15,
                    pointerType: 'touch',
                    clientX: x,
                    clientY: y,
                  })
                );
                const pressedOnDown = el.getAttribute('data-pressed');
                window.dispatchEvent(
                  new PointerEvent('pointerup', {
                    bubbles: true,
                    cancelable: true,
                    isPrimary: true,
                    button: 0,
                    pointerId: 15,
                    pointerType: 'touch',
                    clientX: x,
                    clientY: y,
                  })
                );
              })
          );
          expect(fileShortTap.pressedOnDown).toBe('true');
          expect(fileShortTap.releasedAfterTap).toBe(true);
          await page.waitForTimeout(300);
          expect(fileTapDownloads).toBe(0);
          await expect(fileRow.locator('..')).toHaveAttribute('aria-selected', 'false');
        } finally {
          page.off('download', onDemoDownload);
        }

        await dispatchTouch(fileRow, 'pointerdown', { pointerId: 3 });
        await page.waitForTimeout(450);
        await dispatchTouch(fileRow, 'pointerup', { pointerId: 3, onWindow: true });
        await expect(fileRow.locator('..')).toHaveAttribute('aria-selected', 'true');

        await dispatchTouch(firstFolderRow, 'pointerdown', { pointerId: 4 });
        await dispatchTouch(firstFolderRow, 'pointerup', { pointerId: 4, onWindow: true });
        await expect(firstFolderRow.locator('..')).toHaveAttribute('aria-selected', 'true');
        await page.getByRole('button', { name: 'Clear selection' }).click();
        await expect(fileRow.locator('..')).toHaveAttribute('aria-selected', 'false');

        const viewportTopBeforeEscapeDrag = await page
          .locator('[data-file-table-viewport="true"]')
          .evaluate((el) => el.getBoundingClientRect().top);
        const fileStart = await dispatchTouch(fileRow, 'pointerdown', { pointerId: 5 });
        await page.waitForTimeout(450);
        await dispatchTouch(fileRow, 'pointermove', {
          pointerId: 5,
          x: fileStart.clientX + 12,
          y: fileStart.clientY,
          onWindow: true,
        });
        await expect(page.locator('html')).toHaveAttribute('data-touch-dragging', 'true');
        const dropStrip = page.locator('[data-touch-drop-strip="true"]');
        await expect(dropStrip).toBeVisible();
        await assertCenteredDropStrip(390, viewportTopBeforeEscapeDrag);

        await page.keyboard.press('Escape');
        await expect(page.locator('html')).not.toHaveAttribute('data-touch-dragging', 'true');
        await expect(dropStrip).toBeHidden();
        await expect(fileRow.locator('..')).toHaveAttribute('aria-selected', 'false');

        const dragStart = await dispatchTouch(fileRow, 'pointerdown', { pointerId: 6 });
        await page.waitForTimeout(450);
        await dispatchTouch(fileRow, 'pointermove', {
          pointerId: 6,
          x: dragStart.clientX + 12,
          y: dragStart.clientY,
          onWindow: true,
        });
        await expect(page.locator('html')).toHaveAttribute('data-touch-dragging', 'true');
        const targetFolderBox = await firstFolderRow.boundingBox();
        expect(targetFolderBox).not.toBeNull();
        const targetFolderX = targetFolderBox!.x + Math.min(targetFolderBox!.width, 200) / 2;
        await dispatchTouch(fileRow, 'pointermove', {
          pointerId: 6,
          x: targetFolderX,
          y: targetFolderBox!.y + targetFolderBox!.height / 2,
          onWindow: true,
        });
        await dispatchTouch(fileRow, 'pointerup', {
          pointerId: 6,
          x: targetFolderX,
          y: targetFolderBox!.y + targetFolderBox!.height / 2,
          onWindow: true,
        });
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        await expect(
          page.locator('[data-file-table-viewport="true"] [role="row"]', {
            hasText: 'Welcome to Tsubasa~.txt',
          })
        ).toHaveCount(0);

        await dispatchTouch(firstFolderRow, 'pointerdown', { pointerId: 7 });
        await dispatchTouch(firstFolderRow, 'pointerup', { pointerId: 7, onWindow: true });
        await expect(page.locator('nav[aria-label="Breadcrumb"]')).toContainText(folderName);
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        const movedFileRow = page
          .locator('[data-file-table-viewport="true"] [role="row"]', {
            hasText: 'Welcome to Tsubasa~.txt',
          })
          .locator('[data-row="true"]');
        await expect(movedFileRow).toBeVisible();

        const viewportTopBeforeNestedDrag = await page
          .locator('[data-file-table-viewport="true"]')
          .evaluate((el) => el.getBoundingClientRect().top);
        const backStart = await dispatchTouch(movedFileRow, 'pointerdown', { pointerId: 8 });
        await page.waitForTimeout(450);
        await dispatchTouch(movedFileRow, 'pointermove', {
          pointerId: 8,
          x: backStart.clientX + 12,
          y: backStart.clientY,
          onWindow: true,
        });
        const nestedDropStrip = page.locator('[data-touch-drop-strip="true"]');
        const rootDropTarget = nestedDropStrip.locator('[data-drop-path="/"]');
        const nestedTrashTarget = nestedDropStrip.locator('[data-drop-trash="true"]');
        await expect(rootDropTarget).toBeVisible();
        await expect(nestedTrashTarget).toBeVisible();
        await assertCenteredDropStrip(390, viewportTopBeforeNestedDrag);
        const rootDropBox = await rootDropTarget.boundingBox();
        expect(rootDropBox).not.toBeNull();
        await dispatchTouch(movedFileRow, 'pointermove', {
          pointerId: 8,
          x: rootDropBox!.x + rootDropBox!.width / 2,
          y: rootDropBox!.y + rootDropBox!.height / 2,
          onWindow: true,
        });
        await dispatchTouch(movedFileRow, 'pointerup', {
          pointerId: 8,
          x: rootDropBox!.x + rootDropBox!.width / 2,
          y: rootDropBox!.y + rootDropBox!.height / 2,
          onWindow: true,
        });
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        await expect(movedFileRow).toHaveCount(0);

        await page.setViewportSize({ width: 320, height: 568 });
        await page.getByRole('button', { name: 'New folder' }).click();
        const deepModal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
        await deepModal.getByLabel('Folder name').fill('Very Long Wrapped Subfolder');
        await deepModal.getByRole('button', { name: 'Create' }).click();
        await expect(deepModal).toBeHidden();
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        await page.getByRole('button', { name: 'Clear selection' }).click();
        const deepFolderRow = page
          .locator('[data-file-table-viewport="true"] [role="row"]', {
            hasText: 'Very Long Wrapped Subfolder',
          })
          .locator('[data-row="true"]');
        await dispatchTouch(deepFolderRow, 'pointerdown', { pointerId: 13 });
        await dispatchTouch(deepFolderRow, 'pointerup', { pointerId: 13, onWindow: true });
        await expect(page.locator('nav[aria-label="Breadcrumb"]')).toContainText(
          'Very Long Wrapped Subfolder'
        );
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        await page.getByRole('button', { name: 'New folder' }).click();
        const deepChildModal = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
        await deepChildModal.getByLabel('Folder name').fill('Inner Item');
        await deepChildModal.getByRole('button', { name: 'Create' }).click();
        await expect(deepChildModal).toBeHidden();
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        await page.getByRole('button', { name: 'Clear selection' }).click();
        const innerRow = page
          .locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'Inner Item' })
          .locator('[data-row="true"]');
        const viewportTopBeforeWrappedDrag = await page
          .locator('[data-file-table-viewport="true"]')
          .evaluate((el) => el.getBoundingClientRect().top);
        const wrappedStart = await dispatchTouch(innerRow, 'pointerdown', { pointerId: 14 });
        await page.waitForTimeout(450);
        await dispatchTouch(innerRow, 'pointermove', {
          pointerId: 14,
          x: wrappedStart.clientX + 12,
          y: wrappedStart.clientY,
          onWindow: true,
        });
        await expect(nestedDropStrip).toBeVisible();
        await assertCenteredDropStrip(320, viewportTopBeforeWrappedDrag);
        await page.keyboard.press('Escape');
        await expect(nestedDropStrip).toBeHidden();
        await page.setViewportSize({ width: 390, height: 844 });

        await page.locator('nav[aria-label="Breadcrumb"] button', { hasText: 'All files' }).click();
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        await expect(fileRow).toBeVisible();

        const trashStart = await dispatchTouch(fileRow, 'pointerdown', { pointerId: 9 });
        await page.waitForTimeout(450);
        await dispatchTouch(fileRow, 'pointermove', {
          pointerId: 9,
          x: trashStart.clientX + 12,
          y: trashStart.clientY,
          onWindow: true,
        });
        const trashDropTarget = page.locator('[data-touch-drop-strip="true"] [data-drop-trash="true"]');
        await expect(trashDropTarget).toBeVisible();
        const trashDropBox = await trashDropTarget.boundingBox();
        expect(trashDropBox).not.toBeNull();
        await dispatchTouch(fileRow, 'pointermove', {
          pointerId: 9,
          x: trashDropBox!.x + trashDropBox!.width / 2,
          y: trashDropBox!.y + trashDropBox!.height / 2,
          onWindow: true,
        });
        await dispatchTouch(fileRow, 'pointerup', {
          pointerId: 9,
          x: trashDropBox!.x + trashDropBox!.width / 2,
          y: trashDropBox!.y + trashDropBox!.height / 2,
          onWindow: true,
        });
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        await expect(fileRow).toHaveCount(0);

        await page.getByRole('button', { name: 'Toggle navigation drawer' }).click();
        const mobileSidebar = page.locator('#mobile-sidebar-dialog[open]');
        await mobileSidebar.locator('nav[aria-label="Main Navigation"] button', { hasText: 'Trash' }).click();
        await mobileSidebar.getByRole('button', { name: 'Close navigation drawer' }).click();
        await expect(mobileSidebar).toBeHidden();
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        const trashedRow = page
          .locator('[data-file-table-viewport="true"] [role="row"]', {
            hasText: 'Welcome to Tsubasa~.txt',
          })
          .locator('[data-row="true"]');
        await expect(trashedRow).toBeVisible();
        await dispatchTouch(trashedRow, 'pointerdown', { pointerId: 10 });
        await dispatchTouch(trashedRow, 'pointerup', { pointerId: 10, onWindow: true });
        await expect(trashedRow.locator('..')).toHaveAttribute('aria-selected', 'true');

        await page.getByRole('button', { name: 'Toggle navigation drawer' }).click();
        await expect(mobileSidebar).toBeVisible();
        await mobileSidebar.locator('nav[aria-label="Main Navigation"] button', { hasText: 'All files' }).click();
        await mobileSidebar.getByRole('button', { name: 'Close navigation drawer' }).click();
        await expect(mobileSidebar).toBeHidden();
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });

        const newFolderBtn = page.getByRole('button', { name: 'New folder' });
        const tapTimeline = await newFolderBtn.evaluate(
          (btn) =>
            new Promise<{
              events: string[];
              openDuringPress: boolean;
              openAtRelease: boolean;
              pressedAtOpen: string | null;
              releasingAtOpen: string | null;
            }>((resolve, reject) => {
              const events: string[] = [];
              let openDuringPress = false;
              let openAtRelease = false;
              let pressedAtOpen: string | null = null;
              let releasingAtOpen: string | null = null;
              const isModalOpen = () =>
                Boolean(document.querySelector('dialog[data-tsubasa-dialog="modal"][open]'));
              const timeout = window.setTimeout(() => {
                observer.disconnect();
                reject(
                  new Error(`Timed out waiting for 2-phase button tap (events=${JSON.stringify(events)})`)
                );
              }, 3000);
              const observer = new MutationObserver(() => {
                const pressed = btn.getAttribute('data-pressed');
                const releasing = btn.getAttribute('data-releasing');
                if (pressed === 'true' && !events.includes('pressed')) {
                  events.push('pressed');
                  openDuringPress = isModalOpen();
                }
                if (
                  pressed === null &&
                  releasing === 'true' &&
                  events.includes('pressed') &&
                  !events.includes('releasing')
                ) {
                  events.push('releasing');
                  openAtRelease = isModalOpen();
                }
                if (isModalOpen() && !events.includes('opened')) {
                  pressedAtOpen = btn.getAttribute('data-pressed');
                  releasingAtOpen = btn.getAttribute('data-releasing');
                  events.push('opened');
                  window.clearTimeout(timeout);
                  observer.disconnect();
                  resolve({
                    events,
                    openDuringPress,
                    openAtRelease,
                    pressedAtOpen,
                    releasingAtOpen,
                  });
                }
              });
              observer.observe(btn, { attributes: true, attributeFilter: ['data-pressed', 'data-releasing'] });
              observer.observe(document.body, {
                subtree: true,
                childList: true,
                attributes: true,
                attributeFilter: ['open'],
              });

              btn.dispatchEvent(
                new PointerEvent('pointerdown', {
                  bubbles: true,
                  isPrimary: true,
                  button: 0,
                  pointerId: 11,
                  pointerType: 'touch',
                })
              );
              btn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
              if (btn.getAttribute('data-pressed') === 'true' && !events.includes('pressed')) {
                events.push('pressed');
                openDuringPress = isModalOpen();
              }
            })
        );
        expect(tapTimeline.events).toEqual(['pressed', 'releasing', 'opened']);
        expect(tapTimeline.openDuringPress).toBe(false);
        expect(tapTimeline.openAtRelease).toBe(false);
        expect(tapTimeline.pressedAtOpen).toBeNull();
        expect(tapTimeline.releasingAtOpen).toBeNull();
        const modalAfterDelay = page.locator('dialog[data-tsubasa-dialog="modal"][open]');
        await expect(modalAfterDelay).toBeVisible();
        await modalAfterDelay.getByRole('button', { name: 'Cancel' }).click();
        await expect(modalAfterDelay).toBeHidden();

        await page.emulateMedia({ reducedMotion: 'reduce' });
        const reducedTapState = await newFolderBtn.evaluate((btn) => {
          btn.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              isPrimary: true,
              button: 0,
              pointerId: 12,
              pointerType: 'touch',
            })
          );
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
          return {
            pressed: btn.getAttribute('data-pressed'),
            releasing: btn.getAttribute('data-releasing'),
          };
        });
        expect(reducedTapState.pressed).toBeNull();
        expect(reducedTapState.releasing).toBeNull();
        await expect(page.locator('dialog[open]')).toBeVisible();
        await page.locator('dialog[open]').getByRole('button', { name: 'Cancel' }).click();
      });
    } finally {
      await touchCtx.close();
    }

    const narrowMouseCtx = await createIsolatedContext(browser, {
      viewport: { width: 390, height: 844 },
      hasTouch: false,
      isMobile: false,
    });
    try {
      const page = await narrowMouseCtx.newPage();
      await withGuardedDemoPage(page, async (guard) => {
        const firstFolder = page
          .locator('[data-file-table-viewport="true"] [role="row"] [data-item-kind="folder"]')
          .first();
        const folderName = (await firstFolder.locator('[role="gridcell"]').nth(1).innerText()).trim();
        await firstFolder.click();
        await expect(firstFolder.locator('..')).toHaveAttribute('aria-selected', 'true');
        await expect(page.locator('nav[aria-label="Breadcrumb"]')).not.toContainText(folderName);

        await firstFolder.dblclick();
        await waitForWorkspaceIdle(page, { requireDebugHook: true, errorGuard: guard });
        await expect(page.locator('nav[aria-label="Breadcrumb"]')).toContainText(folderName);
      });
    } finally {
      await narrowMouseCtx.close();
    }
  });
});
