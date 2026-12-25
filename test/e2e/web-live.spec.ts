import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, test, type Download, type Page, type Response } from '@playwright/test';
import yauzl from 'yauzl';
import type { StartedTsubasaServer } from '../../src/server/index.js';
import { getPackageRootDir } from '../../src/server/paths.js';
import type { DebugStateResponse } from '../../src/server/routes/debug.js';
import type {
  DesktopAuthCompletedPayload,
  DesktopDownloadItem,
  DesktopDownloadRequest,
  DesktopThemeChoice,
  TsubasaDesktopBridge,
} from '../../src/shared/desktop.js';
import {
  startFakeDriveServer,
  type FakeDriveAccountHandle,
  type FakeDriveServer,
} from '../helpers/fakeDriveServer.js';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';
import {
  assertGeometryParity,
  attachPageErrorGuards,
  measureShellGeometry,
  runAxeAudit,
  waitForWorkspaceIdle,
  type PageErrorGuard,
} from './helpers.js';

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const DESKTOP_VIEWPORT = { width: 1366, height: 768 } as const;

interface SeededAccount {
  id: string;
  handle: FakeDriveAccountHandle;
}

interface MockDesktopRecorder {
  titles: string[];
  themeChoices: DesktopThemeChoice[];
  currentTheme: DesktopThemeChoice;
  elevatedCalls: number;
  authCallbacks: Array<(payload: DesktopAuthCompletedPayload) => void>;
  startedDownloads: DesktopDownloadRequest[];
  pausedDownloads: string[];
  resumedDownloads: string[];
  cancelledDownloads: string[];
  revealedDownloads: string[];
  dismissedDownloads: string[];
  downloadCallbacks: Array<(item: DesktopDownloadItem) => void>;
}

declare global {
  interface Window {
    __mockDesktopRecorder?: MockDesktopRecorder;
  }
}

async function collectNodeStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function extractZipEntries(buf: Buffer): Promise<Map<string, Buffer>> {
  const zipfile = await yauzl.fromBufferPromise(buf, {
    validateEntrySizes: true,
    strictFileNames: true,
  });
  const entries = new Map<string, Buffer>();
  try {
    for await (const entry of zipfile.eachEntry()) {
      if (entry.fileName.endsWith('/')) {
        continue;
      }
      const stream = await zipfile.openReadStreamPromise(entry);
      entries.set(entry.fileName, await collectNodeStream(stream));
    }
  } finally {
    zipfile.close();
  }
  return entries;
}

async function readDownloadBuffer(download: Download): Promise<Buffer> {
  const filePath = await download.path();
  if (!filePath) {
    const failure = await download.failure();
    throw new Error(`Download failed without file path: ${failure ?? 'unknown error'}`);
  }
  return fs.promises.readFile(filePath);
}

async function fetchRawHeadersWithGzip(
  url: string,
  method: 'GET' | 'HEAD' = 'GET'
): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: { 'Accept-Encoding': 'gzip, deflate, br' },
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, headers: res.headers });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

function watchResponse(
  page: Page,
  predicate: (res: Response) => boolean,
  timeout = 10_000
): Promise<Response> {
  const promise = page.waitForResponse(predicate, { timeout });
  promise.catch(() => {});
  return promise;
}

async function captureNativeDownload(
  page: Page,
  errorGuard: PageErrorGuard,
  trigger: () => Promise<void>
): Promise<Download> {
  const context = page.context();
  const popupPages = new Set<Page>();

  let resolveDownload!: (value: Download) => void;
  let rejectDownload!: (reason: unknown) => void;
  const downloadPromise = new Promise<Download>((resolve, reject) => {
    resolveDownload = resolve;
    rejectDownload = reject;
  });
  downloadPromise.catch(() => {});

  const onDownload = (dl: Download) => {
    resolveDownload(dl);
  };
  const onPopup = (popup: Page) => {
    popupPages.add(popup);
    popup.on('download', onDownload);
  };
  const onPageClose = () => {
    rejectDownload(new Error('Page closed before native browser download started'));
  };

  page.on('download', onDownload);
  page.on('close', onPageClose);
  context.on('page', onPopup);

  const timeout = setTimeout(() => {
    rejectDownload(new Error('Timed out waiting for native browser download'));
  }, 15_000);

  try {
    await errorGuard.race(trigger());
    return await errorGuard.race(downloadPromise);
  } finally {
    clearTimeout(timeout);
    page.off('download', onDownload);
    page.off('close', onPageClose);
    context.off('page', onPopup);
    for (const popup of popupPages) {
      popup.off('download', onDownload);
    }
  }
}

test.describe('Mode B: Live server + Fake Drive browser E2E (S3-4)', () => {
  let fakeDrive: FakeDriveServer | undefined;
  let env: ServerTestEnv | undefined;
  let server: StartedTsubasaServer | undefined;
  let buildTsubasaAppProperties: typeof import('../../src/server/drive/core/appProperties.js').buildTsubasaAppProperties;
  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  let resetDriveRuntimeStateForTests: (() => void) | undefined;

  function requireRuntime(): {
    fakeDrive: FakeDriveServer;
    env: ServerTestEnv;
    server: StartedTsubasaServer;
  } {
    if (!fakeDrive || !env || !server) {
      throw new Error('Mode B live server runtime is not initialized');
    }
    return { fakeDrive, env, server };
  }

  function seedAuthorizedAccount(
    accountId: string,
    email: string,
    displayName: string,
    poolId = 1
  ): SeededAccount {
    const rt = requireRuntime();
    const handle = rt.fakeDrive.addAccount({
      accountId,
      email,
      displayName,
      quotaLimitBytes: QUOTA_15GB,
      quotaUsedBytes: 0,
    });

    const oauthDir = path.join(rt.env.homeDir, '.oauths');
    fs.mkdirSync(oauthDir, { recursive: true });
    fs.writeFileSync(
      path.join(oauthDir, `${accountId}.json`),
      JSON.stringify({
        installed: {
          client_id: handle.clientId,
          client_secret: handle.clientSecret,
          redirect_uris: [`${rt.server.url}/api/auth/callback`],
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(oauthDir, `${accountId}.tokens.json`),
      JSON.stringify({
        access_token: handle.accessToken,
        refresh_token: handle.refreshToken,
        expiry_date: Date.now() + 3_600_000,
      }),
      'utf8'
    );

    authPool.scan();

    rt.env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
         VALUES (?, ?, ?, ?, ?, 0, ?, 'idle')`
      )
      .run(
        accountId,
        handle.email,
        displayName,
        poolId,
        handle.quotaLimitBytes,
        handle.rootFolderId
      );

    return { id: accountId, handle };
  }

  function seedLocalFolder(poolId: number, virtualPath: string): string {
    const rt = requireRuntime();
    const segments = virtualPath.split('/').filter(Boolean);
    let current = '';
    let parentId: string | null = null;
    for (const segment of segments) {
      current += `/${segment}`;
      const id = `${poolId}:${current}`;
      rt.env.sqlite
        .prepare(
          `INSERT OR IGNORE INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(id, poolId, current, segment, parentId);
      parentId = id;
    }
    return `${poolId}:${virtualPath}`;
  }

  function seedSyncedFile(opts: {
    id: string;
    account: SeededAccount;
    driveFileId: string;
    virtualPath: string;
    content: Buffer;
    mimeType?: string;
    poolId?: number;
  }): { id: string; driveFileId: string; md5: string; virtualPath: string; name: string } {
    const rt = requireRuntime();
    const poolId = opts.poolId ?? 1;
    const normPath = opts.virtualPath.startsWith('/') ? opts.virtualPath : `/${opts.virtualPath}`;
    const name = path.posix.basename(normPath);
    const parentDir = path.posix.dirname(normPath);
    const folderId = parentDir === '/' ? null : seedLocalFolder(poolId, parentDir);
    const md5 = crypto.createHash('md5').update(opts.content).digest('hex');

    rt.fakeDrive.seedFile(opts.account.handle.email, {
      id: opts.driveFileId,
      name,
      mimeType: opts.mimeType ?? 'application/octet-stream',
      parents: [opts.account.handle.rootFolderId],
      content: opts.content,
      appProperties: buildTsubasaAppProperties({ virtualId: opts.id }),
    });

    rt.env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, folder_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, is_trashed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .run(
        opts.id,
        poolId,
        folderId,
        normPath,
        name,
        opts.content.byteLength,
        opts.mimeType ?? 'application/octet-stream',
        md5,
        opts.account.id,
        opts.driveFileId
      );

    return { id: opts.id, driveFileId: opts.driveFileId, md5, virtualPath: normPath, name };
  }

  async function fetchDebugState(): Promise<DebugStateResponse> {
    const rt = requireRuntime();
    const res = await fetch(`${rt.server.url}/api/debug/state`);
    expect(res.status).toBe(200);
    return (await res.json()) as DebugStateResponse;
  }

  test.beforeAll(async () => {
    const staticDir = path.join(getPackageRootDir(), 'dist');
    const indexHtmlPath = path.join(staticDir, 'index.html');
    if (!fs.existsSync(indexHtmlPath)) {
      throw new Error(`Missing compiled web build at ${indexHtmlPath}. Run npm run build:web first.`);
    }

    fakeDrive = await startFakeDriveServer();
    try {
      env = await createServerTestEnv({
        debug: true,
        env: {
          TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
          TSUBASA_DRIVE_RETRY_SCALE: '0.01',
        },
      });

      const [authMod, driveDebugMod, appPropertiesMod] = await Promise.all([
        import('../../src/server/drive/core/auth.js'),
        import('../../src/server/drive/debugState.js'),
        import('../../src/server/drive/core/appProperties.js'),
      ]);
      buildTsubasaAppProperties = appPropertiesMod.buildTsubasaAppProperties;
      authPool = authMod.authPool;
      resetDriveRuntimeStateForTests = driveDebugMod.resetDriveRuntimeStateForTests;

      server = await env.startServer({
        port: 0,
        hostname: '127.0.0.1',
        skipBackgroundStartup: true,
        enableCompress: true,
        staticDir,
      });
    } catch (err) {
      resetDriveRuntimeStateForTests?.();
      await env?.cleanup().catch(() => {});
      await fakeDrive?.close().catch(() => {});
      throw err;
    }
  });

  test.beforeEach(() => {
    const rt = requireRuntime();
    rt.fakeDrive.reset();
    rt.env.reset(resetDriveRuntimeStateForTests);
    const oauthDir = path.join(rt.env.homeDir, '.oauths');
    fs.rmSync(oauthDir, { recursive: true, force: true });
    fs.mkdirSync(oauthDir, { recursive: true });
  });

  test.afterAll(async () => {
    try {
      resetDriveRuntimeStateForTests?.();
    } finally {
      try {
        await server?.close();
      } finally {
        try {
          await env?.cleanup();
        } finally {
          await fakeDrive?.close();
        }
      }
    }
  });

  for (const scenario of [
    { name: 'fine desktop', viewport: DESKTOP_VIEWPORT, hasTouch: false, rowHeight: 36, actionSize: 26 },
    { name: 'coarse desktop', viewport: DESKTOP_VIEWPORT, hasTouch: true, rowHeight: 44, actionSize: 36 },
    { name: 'coarse mobile', viewport: { width: 390, height: 844 }, hasTouch: true, rowHeight: 64, actionSize: 36 },
  ]) {
    test(`two-tab useTabLock mounts non-interactive GhostWorkspaceBackdrop matching live shell geometry (${scenario.name})`, async ({
      browser,
    }) => {
      const rt = requireRuntime();
      const accA = seedAuthorizedAccount('acc-lock-a', 'lock-a@example.com', 'Lock Account A');
      seedLocalFolder(1, '/Projects');
      seedSyncedFile({
        id: 'file-lock-1',
        account: accA,
        driveFileId: 'drv-lock-1',
        virtualPath: '/readme.txt',
        content: Buffer.from('live shell geometry seed'),
        mimeType: 'text/plain',
      });

      const context = await browser.newContext({ viewport: scenario.viewport, hasTouch: scenario.hasTouch });
      let guard1: PageErrorGuard | undefined;
      let guard2: PageErrorGuard | undefined;
      try {
        const page1 = await context.newPage();
        guard1 = attachPageErrorGuards(page1);
        await guard1.race(page1.goto(rt.server.url));
        await waitForWorkspaceIdle(page1, { errorGuard: guard1 });
        await expect(page1.getByText('readme.txt')).toBeVisible();
        const liveFolderRow = page1.locator('[data-file-table-viewport="true"] [role="row"][aria-rowindex="2"]');
        await expect(liveFolderRow).toContainText('Projects');
        const liveAction = await liveFolderRow.getByRole('button', { name: 'Share folder Projects', exact: true }).boundingBox();
        expect(liveAction).toMatchObject({ width: scenario.actionSize, height: scenario.actionSize });

        const liveGeometry = await measureShellGeometry(page1, 'live');

        const page2 = await context.newPage();
        guard2 = attachPageErrorGuards(page2);
        await guard2.race(page2.goto(rt.server.url));

        const blockedDialog = page2.locator('dialog[open]');
        await expect(blockedDialog).toBeVisible();
        await expect(blockedDialog).toContainText('Tsubasa~ Cloud is already open');
        await expect(blockedDialog).toContainText('Another Tsubasa~ Cloud tab is already open.');

        const ghostBackdrop = page2.locator('[data-theme] > div[aria-hidden="true"]');
        await expect(ghostBackdrop).toBeVisible();
        const ghostComputed = await ghostBackdrop.evaluate((el) => {
          const style = getComputedStyle(el);
          return {
            pointerEvents: style.pointerEvents,
            filter: style.filter,
          };
        });
        expect(ghostComputed.pointerEvents).toBe('none');
        expect(ghostComputed.filter).toContain('blur(');

        const ghostGeometry = await measureShellGeometry(page2, 'ghost');
        assertGeometryParity(ghostGeometry, liveGeometry, {
          tolerancePx: 1,
          requireGhostPointerEventsNone: true,
          expectedRowHeightPx: scenario.rowHeight,
        });
        const ghostAction = await ghostBackdrop.locator(':scope > aside + div > header + div + div > div:nth-child(2) > div:nth-child(2) > div:last-child > span').first().boundingBox();
        expect(ghostAction).toMatchObject({ width: scenario.actionSize, height: scenario.actionSize });

        await runAxeAudit(page2);

        guard1.assertNoErrors();
        guard2.assertNoErrors();
      } finally {
        guard2?.dispose();
        guard1?.dispose();
        await context.close();
      }
    });
  }

  test('409 heartbeat preemption transitions active browser tab to TabBlockedModal', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    seedAuthorizedAccount('acc-preempt', 'preempt@example.com', 'Preempt Account');

    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page, {
        allowedConsoleErrors: [/status of 409/i],
      });

      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });

      const beforeDebug = await fetchDebugState();
      expect(beforeDebug.serverCore.activeInstanceLease?.ownerKind).toBe('browser');

      const preemptRes = await fetch(`${rt.server.url}/api/instance/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          instanceId: 'electron-preempt-e2e',
          ownerKind: 'electron',
        }),
      });
      expect(preemptRes.status).toBe(200);

      const afterPreempt = await fetchDebugState();
      expect(afterPreempt.serverCore.activeInstanceLease?.ownerKind).toBe('electron');

      const heartbeat409Promise = watchResponse(
        page,
        (res) => res.url().includes('/api/instance/heartbeat') && res.status() === 409
      );
      await page.evaluate(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      const heartbeatRes = await guard.race(heartbeat409Promise);
      expect(heartbeatRes.status()).toBe(409);

      const blockedDialog = page.locator('dialog[open]');
      await expect(blockedDialog).toBeVisible();
      await expect(blockedDialog).toContainText('Tsubasa~ Cloud is already open');
      await expect(blockedDialog).toContainText('The Tsubasa~ Cloud desktop app is already running.');

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('?auth=success broadcasts AUTH_COMPLETED to active tab and strips OAuth query params', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    seedAuthorizedAccount('acc-initial', 'initial@example.com', 'Initial Account');

    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard1: PageErrorGuard | undefined;
    let guard2: PageErrorGuard | undefined;
    try {
      const page1 = await context.newPage();
      guard1 = attachPageErrorGuards(page1);
      await guard1.race(page1.goto(rt.server.url));
      await waitForWorkspaceIdle(page1, { errorGuard: guard1 });
      await expect(page1.locator('aside').getByText('Initial Account')).toBeVisible();

      seedAuthorizedAccount('acc-newly-linked', 'linked@example.com', 'Newly Linked Account');

      const page2 = await context.newPage();
      guard2 = attachPageErrorGuards(page2);
      const reloadClusterPromise = watchResponse(
        page1,
        (res) => res.url().includes('/api/accounts/pool') && res.status() === 200
      );

      await guard2.race(
        page2.goto(`${rt.server.url}/?auth=success&account=acc-newly-linked&poolId=1&conflicts=0`)
      );

      const linkedDialog = page2.locator('dialog[open]');
      await expect(linkedDialog).toBeVisible();
      await expect(linkedDialog).toContainText('Account linked');
      await expect(linkedDialog).toContainText('acc-newly-linked is linked to Tsubasa~ Cloud.');

      await expect.poll(() => new URL(page2.url()).search).toBe('');

      await guard1.race(reloadClusterPromise);
      await expect(page1.locator('aside').getByText('Newly Linked Account')).toBeVisible();

      guard1.assertNoErrors();
      guard2.assertNoErrors();
    } finally {
      guard2?.dispose();
      guard1?.dispose();
      await context.close();
    }
  });

  test('raw XHR /api/files/upload reports progress, aborts mid-upload, and retries to completion', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    seedAuthorizedAccount('acc-upload', 'upload@example.com', 'Upload Account');

    const payload = Buffer.alloc(128 * 1024, 0x5a);
    const expectedMd5 = crypto.createHash('md5').update(payload).digest('hex');

    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });

      const fileInput = page.locator('input[type="file"][multiple]:not([webkitdirectory])');
      await fileInput.setInputFiles({
        name: 'xhr-live.bin',
        mimeType: 'application/octet-stream',
        buffer: payload,
      });

      const uploadDialog = page.locator('dialog[open][aria-label="Upload files"]');
      await expect(uploadDialog).toBeVisible();
      await expect(uploadDialog.getByText('xhr-live.bin', { exact: true })).toBeVisible();

      const startBtn = uploadDialog.getByRole('button', { name: 'Start upload' });
      await expect(startBtn).toBeEnabled();

      const barrierId = rt.fakeDrive.addBarrier({
        method: 'POST',
        pathPrefix: '/upload/drive/v3/files',
        once: true,
      });

      try {
        await startBtn.click();
        await guard.race(rt.fakeDrive.waitForBarrierHit(barrierId, 10_000));
        await expect
          .poll(async () => (await fetchDebugState()).serverCore.inFlightAccountReservations['acc-upload'] ?? 0)
          .toBeGreaterThan(0);

        const cancelBtn = uploadDialog.getByRole('button', { name: 'Cancel upload' });
        await expect(cancelBtn).toBeVisible();

        await expect
          .poll(async () =>
            uploadDialog.evaluate((dialogEl) => {
              const bars = Array.from(dialogEl.querySelectorAll<HTMLElement>('div[style*="scaleX"]'));
              return bars.some((bar) => {
                const match = /scaleX\(([^)]+)\)/.exec(bar.style.transform);
                return match !== null && Number(match[1]) > 0;
              });
            })
          )
          .toBe(true);

        await uploadDialog.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(uploadDialog).toBeHidden();

        const uploadPill = page.locator('[data-transfer-activity-bar="true"] [data-transfer-pill="upload"]');
        await expect(uploadPill).toBeVisible();
        await expect(uploadPill).toContainText('Uploading');
        await expect(uploadPill.getByRole('button', { name: 'Cancel upload' })).toBeVisible();
        expect((await fetchDebugState()).serverCore.inFlightAccountReservations['acc-upload'] ?? 0).toBeGreaterThan(0);

        await uploadPill.locator('[data-transfer-open="upload"]').click();
        await expect(uploadDialog).toBeVisible();
        await expect(uploadPill).toBeVisible();

        const [failedRequest] = await guard.race(Promise.all([
          page.waitForEvent('requestfailed', {
            predicate: (request) => request.url().includes('/api/files/upload') && request.method() === 'POST',
            timeout: 10_000,
          }),
          cancelBtn.click(),
        ]));
        expect(failedRequest.failure()?.errorText).toContain('ERR_ABORTED');
        await expect(uploadDialog.getByText('Cancelled')).toBeVisible();
        await expect
          .poll(async () => {
            const state = await fetchDebugState();
            return {
              reservations: Object.keys(state.serverCore.inFlightAccountReservations),
              uploadPaths: state.drive.inFlightUploadPaths,
            };
          })
          .toEqual({ reservations: [], uploadPaths: [] });
        const cancelledRows = rt.env.sqlite
          .prepare('SELECT id FROM files WHERE name = ?')
          .all('xhr-live.bin');
        expect(cancelledRows).toHaveLength(0);

        const retryBtn = uploadDialog.getByRole('button', { name: /Retry failed \(1\)/ });
        await expect(retryBtn).toBeVisible();
      } finally {
        rt.fakeDrive.releaseBarrier(barrierId);
      }

      const uploadResponsePromise = watchResponse(
        page,
        (res) => res.url().includes('/api/files/upload') && res.request().method() === 'POST'
      );
      await uploadDialog.getByRole('button', { name: /Retry failed \(1\)/ }).click();
      const uploadResponse = await guard.race(uploadResponsePromise);
      expect(uploadResponse.status()).toBe(200);

      await expect(uploadDialog.getByText('Complete')).toBeVisible();
      await uploadDialog.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(uploadDialog).toBeHidden();

      await expect(page.getByRole('grid', { name: 'Files' }).getByText('xhr-live.bin')).toBeVisible();

      const dbRows = rt.env.sqlite
        .prepare(
          'SELECT id, virtual_path, size_bytes, hash, drive_file_id FROM files WHERE name = ?'
        )
        .all('xhr-live.bin') as Array<{
        id: string;
        virtual_path: string;
        size_bytes: number;
        hash: string | null;
        drive_file_id: string;
      }>;
      expect(dbRows).toHaveLength(1);
      expect(dbRows[0]?.virtual_path).toBe('/xhr-live.bin');
      expect(dbRows[0]?.size_bytes).toBe(payload.byteLength);
      expect(dbRows[0]?.hash).toBe(expectedMd5);

      const driveFile = rt.fakeDrive.getFile(dbRows[0].drive_file_id);
      expect(driveFile).toBeDefined();
      expect(driveFile?.content.equals(payload)).toBe(true);

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('single-file download and archive ZIP download ticket stream exact bytes without gzip buffering', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    const acc = seedAuthorizedAccount('acc-dl', 'download@example.com', 'Download Account');
    const singleBytes = Buffer.from('Tsubasa single-file live download payload\n');
    const nestedBytesA = Buffer.from('Folder archive file alpha content');
    const nestedBytesB = Buffer.from('Folder archive file beta content 0123456789');

    seedSyncedFile({
      id: 'file-single-dl',
      account: acc,
      driveFileId: 'drv-single-dl',
      virtualPath: '/single-note.txt',
      content: singleBytes,
      mimeType: 'text/plain',
    });
    seedSyncedFile({
      id: 'file-pack-a',
      account: acc,
      driveFileId: 'drv-pack-a',
      virtualPath: '/ArchivePack/alpha.txt',
      content: nestedBytesA,
      mimeType: 'text/plain',
    });
    seedSyncedFile({
      id: 'file-pack-b',
      account: acc,
      driveFileId: 'drv-pack-b',
      virtualPath: '/ArchivePack/sub/beta.bin',
      content: nestedBytesB,
      mimeType: 'application/octet-stream',
    });

    const context = await browser.newContext({
      viewport: DESKTOP_VIEWPORT,
      acceptDownloads: true,
    });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });

      const singleRow = page.getByRole('row').filter({ hasText: 'single-note.txt' });
      await expect(singleRow).toBeVisible();

      const singleDownload = await captureNativeDownload(page, guard, async () => {
        await singleRow.getByRole('button', { name: 'Download file' }).click();
      });

      expect(singleDownload.url()).toContain('/api/files/file-single-dl/download');
      expect(singleDownload.suggestedFilename()).toBe('single-note.txt');
      const downloadedSingle = await readDownloadBuffer(singleDownload);
      expect(downloadedSingle.equals(singleBytes)).toBe(true);
      await expect(page.locator('[data-transfer-pill="download"]')).toHaveCount(0);

      const singleWire = await fetchRawHeadersWithGzip(singleDownload.url(), 'GET');
      expect(singleWire.status).toBe(200);
      expect(singleWire.headers['content-encoding']).toBeUndefined();
      expect(singleWire.headers['content-length']).toBe(String(singleBytes.byteLength));

      const folderRow = page.getByRole('row').filter({ hasText: 'ArchivePack' });
      await expect(folderRow).toBeVisible();

      const ticketResPromise = watchResponse(
        page,
        (res) => res.url().endsWith('/api/items/download') && res.request().method() === 'POST'
      );
      const archiveDownload = await captureNativeDownload(page, guard, async () => {
        await folderRow.getByRole('button', { name: 'Download folder ArchivePack' }).click();
      });

      const ticketRes = await guard.race(ticketResPromise);
      expect(ticketRes.status()).toBe(200);
      const ticketPayload = (await ticketRes.json()) as { ticket?: string; filename?: string };
      expect(typeof ticketPayload.ticket).toBe('string');
      expect(ticketPayload.ticket?.length).toBeGreaterThan(0);
      expect(archiveDownload.url()).toContain(`/api/items/download/${ticketPayload.ticket}`);

      const archiveWire = await fetchRawHeadersWithGzip(archiveDownload.url(), 'HEAD');
      expect(archiveWire.status).toBe(200);
      expect(archiveWire.headers['content-type']).toContain('application/zip');
      expect(archiveWire.headers['content-encoding']).toBeUndefined();

      const zipBuf = await readDownloadBuffer(archiveDownload);
      const extracted = await extractZipEntries(zipBuf);
      expect(extracted.get('ArchivePack/alpha.txt')?.equals(nestedBytesA)).toBe(true);
      expect(extracted.get('ArchivePack/sub/beta.bin')?.equals(nestedBytesB)).toBe(true);
      expect(extracted.size).toBe(2);

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('NDJSON /api/sync/rebalance/batch/stream delivers incremental progress under compress()', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    const accA = seedAuthorizedAccount('acc-src', 'source@example.com', 'Source Alpha');
    const accB = seedAuthorizedAccount('acc-dst', 'dest@example.com', 'Dest Beta');

    seedSyncedFile({
      id: 'file-rebal-1',
      account: accA,
      driveFileId: 'drv-rebal-1',
      virtualPath: '/alpha-move.txt',
      content: Buffer.from('first file moved via ndjson stream'),
      mimeType: 'text/plain',
    });
    seedSyncedFile({
      id: 'file-rebal-2',
      account: accA,
      driveFileId: 'drv-rebal-2',
      virtualPath: '/beta-move.txt',
      content: Buffer.from('second file gated by barrier for incremental check'),
      mimeType: 'text/plain',
    });

    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });

      await page.getByRole('checkbox', { name: 'Select file alpha-move.txt' }).click();
      await page.getByRole('checkbox', { name: 'Select file beta-move.txt' }).click();

      const moveGroupBtn = page
        .locator('button[title="Move selected files to another account"]')
        .filter({ hasText: 'Source Alpha' });
      await expect(moveGroupBtn).toBeVisible();
      await moveGroupBtn.click();

      const moveDialog = page.locator('dialog[open]');
      await expect(moveDialog).toBeVisible();
      await expect(moveDialog).toContainText('Move files to another account');

      const targetSelect = moveDialog.getByLabel('Target storage account');
      await targetSelect.selectOption(accB.id);

      const barrierId = rt.fakeDrive.addBarrier({
        method: 'POST',
        pathPrefix: '/drive/v3/files/drv-rebal-2/copy',
        once: true,
      });

      const streamResponsePromise = watchResponse(
        page,
        (res) =>
          res.url().includes('/api/sync/rebalance/batch/stream') && res.request().method() === 'POST'
      );

      try {
        await moveDialog.getByRole('button', { name: 'Move files' }).click();
        await guard.race(rt.fakeDrive.waitForBarrierHit(barrierId, 10_000));

        const streamResponse = await guard.race(streamResponsePromise);
        expect(streamResponse.status()).toBe(200);
        expect(streamResponse.headers()['content-type']).toContain('application/x-ndjson');
        expect(streamResponse.headers()['content-encoding']).toBeUndefined();

        await expect(moveDialog).toContainText('Account move progress');
        await expect(moveDialog).toContainText('1 moved');
        await expect(moveDialog.getByText('Moved', { exact: true })).toBeVisible();
        await expect(moveDialog.getByText('Moving', { exact: true })).toBeVisible();

        const activityBar = page.locator('[data-transfer-activity-bar="true"]');
        const movePill = activityBar.locator('[data-transfer-pill="move"]');
        await expect(activityBar).toBeVisible();
        await expect(movePill).toBeVisible();
        await expect(movePill).toContainText('Moving 1/2');

        await moveDialog.getByRole('button', { name: 'Close', exact: true }).last().click();
        await expect(moveDialog).toBeHidden();
        await page.locator('aside nav').getByRole('button', { name: 'Trash' }).click();
        await expect(movePill).toBeVisible();
        await expect(movePill).toContainText('Moving 1/2');

        await page.locator('aside nav').getByRole('button', { name: 'All files' }).click();
        await movePill.click();
        await expect(moveDialog).toBeVisible();
        await expect(movePill).toBeVisible();
      } finally {
        rt.fakeDrive.releaseBarrier(barrierId);
      }

      await expect(moveDialog.getByRole('status')).toContainText('Moved 2 files');
      await moveDialog.getByRole('button', { name: 'Done', exact: true }).click();
      await expect(moveDialog).toBeHidden();
      await expect(page.locator('[data-transfer-activity-bar="true"]')).toHaveCount(0);

      const rows = rt.env.sqlite
        .prepare('SELECT id, account_id FROM files WHERE id IN (?, ?) ORDER BY id')
        .all('file-rebal-1', 'file-rebal-2') as Array<{ id: string; account_id: string }>;
      expect(rows).toEqual([
        { id: 'file-rebal-1', account_id: accB.id },
        { id: 'file-rebal-2', account_id: accB.id },
      ]);

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('mocked window.tsubasaDesktop vs browser fallback handles Electron lease, elevated banner, and theme sync', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    seedAuthorizedAccount('acc-desktop', 'desktop@example.com', 'Desktop Account');

    const browserContext = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let browserGuard: PageErrorGuard | undefined;
    try {
      const browserPage = await browserContext.newPage();
      browserGuard = attachPageErrorGuards(browserPage);
      await browserGuard.race(browserPage.goto(rt.server.url));
      await waitForWorkspaceIdle(browserPage, { errorGuard: browserGuard });

      const browserDebug = await fetchDebugState();
      expect(browserDebug.serverCore.activeInstanceLease?.ownerKind).toBe('browser');
      await expect(browserPage.getByText(/Running as Administrator/)).toHaveCount(0);

      await browserPage.getByRole('button', { name: 'Light mode' }).click();
      await expect(browserPage.locator('html')).toHaveAttribute('data-theme', 'light');
      const storedBrowserTheme = await browserPage.evaluate(() =>
        window.localStorage.getItem('tsubasa-theme-choice')
      );
      expect(storedBrowserTheme).toBe('light');

      browserGuard.assertNoErrors();
    } finally {
      browserGuard?.dispose();
      await browserContext.close();
    }

    const electronContext = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let electronGuard: PageErrorGuard | undefined;
    try {
      await electronContext.addInitScript(() => {
        const recorder: MockDesktopRecorder = {
          titles: [],
          themeChoices: [],
          currentTheme: 'dark',
          elevatedCalls: 0,
          authCallbacks: [],
          startedDownloads: [],
          pausedDownloads: [],
          resumedDownloads: [],
          cancelledDownloads: [],
          revealedDownloads: [],
          dismissedDownloads: [],
          downloadCallbacks: [],
        };
        window.__mockDesktopRecorder = recorder;
        const bridge: TsubasaDesktopBridge = {
          isElectron: true,
          setTitle(title: string) {
            recorder.titles.push(title);
          },
          getThemeChoice(): DesktopThemeChoice {
            return recorder.currentTheme;
          },
          setThemeChoice(choice: DesktopThemeChoice) {
            recorder.currentTheme = choice;
            recorder.themeChoices.push(choice);
          },
          async isElevated(): Promise<boolean> {
            recorder.elevatedCalls += 1;
            return true;
          },
          onAuthCompleted(callback: (payload: DesktopAuthCompletedPayload) => void) {
            recorder.authCallbacks.push(callback);
            return () => {
              const idx = recorder.authCallbacks.indexOf(callback);
              if (idx >= 0) {
                recorder.authCallbacks.splice(idx, 1);
              }
            };
          },
          async startDownload(request: DesktopDownloadRequest): Promise<boolean> {
            recorder.startedDownloads.push(request);
            return true;
          },
          async pauseDownload(id: string): Promise<boolean> {
            recorder.pausedDownloads.push(id);
            return true;
          },
          async resumeDownload(id: string): Promise<boolean> {
            recorder.resumedDownloads.push(id);
            return true;
          },
          async cancelDownload(id: string): Promise<boolean> {
            recorder.cancelledDownloads.push(id);
            return true;
          },
          async revealDownload(id: string): Promise<boolean> {
            recorder.revealedDownloads.push(id);
            return true;
          },
          async dismissDownload(id: string): Promise<boolean> {
            recorder.dismissedDownloads.push(id);
            return true;
          },
          onDownloadUpdated(callback: (item: DesktopDownloadItem) => void) {
            recorder.downloadCallbacks.push(callback);
            return () => {
              const idx = recorder.downloadCallbacks.indexOf(callback);
              if (idx >= 0) {
                recorder.downloadCallbacks.splice(idx, 1);
              }
            };
          },
        };
        window.tsubasaDesktop = bridge;
      });

      const electronPage = await electronContext.newPage();
      electronGuard = attachPageErrorGuards(electronPage);
      await electronGuard.race(electronPage.goto(rt.server.url));
      await waitForWorkspaceIdle(electronPage, { errorGuard: electronGuard });

      const electronDebug = await fetchDebugState();
      expect(electronDebug.serverCore.activeInstanceLease?.ownerKind).toBe('electron');

      await expect(electronPage.locator('html')).toHaveAttribute('data-theme', 'dark');

      const elevatedBanner = electronPage.getByRole('status').filter({
        hasText: 'Running as Administrator',
      });
      await expect(elevatedBanner).toBeVisible();
      await elevatedBanner.getByRole('button', { name: 'Dismiss warning' }).click();
      await expect(elevatedBanner).toBeHidden();

      await electronPage.getByRole('button', { name: 'Light mode' }).click();
      await expect(electronPage.locator('html')).toHaveAttribute('data-theme', 'light');

      const recorderSnapshot = await electronPage.evaluate(() => {
        const rec = window.__mockDesktopRecorder;
        return rec
          ? {
              titlesCount: rec.titles.length,
              lastTitle: rec.titles.at(-1) ?? '',
              themeChoices: [...rec.themeChoices],
              currentTheme: rec.currentTheme,
              elevatedCalls: rec.elevatedCalls,
            }
          : null;
      });
      expect(recorderSnapshot).not.toBeNull();
      expect(recorderSnapshot?.elevatedCalls).toBeGreaterThanOrEqual(1);
      expect(recorderSnapshot?.themeChoices).toContain('light');
      expect(recorderSnapshot?.currentTheme).toBe('light');
      expect(recorderSnapshot?.titlesCount).toBeGreaterThanOrEqual(1);
      expect(recorderSnapshot?.lastTitle).toContain('Tsubasa~');

      electronGuard.assertNoErrors();
    } finally {
      electronGuard?.dispose();
      await electronContext.close();
    }
  });
});
