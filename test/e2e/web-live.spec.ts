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
const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;

function nativeJsonRequest(
  baseUrl: string,
  method: 'POST' | 'DELETE',
  pathname: string,
  headers: Record<string, string>,
  body?: Record<string, unknown>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const url = new URL(pathname, baseUrl);
  const payload = body ? JSON.stringify(body) : '';
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname + url.search,
        method,
        headers: {
          ...headers,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 0;
          if (!text) {
            resolve({ status, body: {} });
            return;
          }
          try {
            resolve({ status, body: JSON.parse(text) as Record<string, unknown> });
          } catch (error) {
            const snippet = text.slice(0, 200);
            const reason = error instanceof Error ? error.message : String(error);
            reject(
              new Error(
                `Invalid JSON response for ${method} ${pathname} (status ${status}): ${reason}. Body: ${JSON.stringify(snippet)}`
              )
            );
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

async function createDesktopSessionProof(baseUrl: string): Promise<string> {
  const res = await nativeJsonRequest(
    baseUrl,
    'POST',
    '/api/lan/desktop-session',
    { 'Sec-Tsubasa-Electron': '1' },
    { visible: true }
  );
  expect(res.status).toBe(200);
  const proof = res.body.proof;
  expect(typeof proof).toBe('string');
  return proof as string;
}

async function deleteDesktopSessionProof(baseUrl: string, proof: string): Promise<void> {
  await nativeJsonRequest(baseUrl, 'DELETE', '/api/lan/desktop-session', {
    'x-tsubasa-electron-proof': proof,
  });
}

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

async function dispatchUploadDrawerDrag(
  page: Page,
  eventType: 'dragenter' | 'dragover' | 'drop',
  files: Array<{ name: string; content: string }>,
  unknownCount = false
) {
  const cancelled = await page.evaluate(({ eventType, files, unknownCount }) => {
    const dialog = document.querySelector<HTMLDialogElement>('dialog[open][aria-label="Upload files"]');
    if (!dialog) throw new Error('Open upload drawer missing');
    const dataTransfer = new DataTransfer();
    for (const file of files) {
      dataTransfer.items.add(new File([file.content], file.name, { type: 'text/plain', lastModified: 1700000000000 }));
    }
    if (unknownCount) Object.defineProperty(dataTransfer, 'items', { value: [] });
    return !dialog.dispatchEvent(new DragEvent(eventType, { bubbles: true, cancelable: true, dataTransfer }));
  }, { eventType, files, unknownCount });
  expect(cancelled).toBe(true);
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

  function seedBrowserPoolAccount(accountId: string, email: string, displayName: string): SeededAccount {
    const rt = requireRuntime();
    const account = seedAuthorizedAccount(accountId, email, displayName);
    const root = rt.fakeDrive.seedFolder(email, {
      name: '_Tsubasa~ Pool 1', parents: [account.handle.rootFolderId],
    });
    rt.env.sqlite.prepare('UPDATE accounts SET root_folder_id = ? WHERE id = ?').run(root.id, accountId);
    return { id: account.id, handle: { ...account.handle, rootFolderId: root.id } };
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
    { name: 'coarse mobile', viewport: MOBILE_VIEWPORT, hasTouch: true, rowHeight: 64, actionSize: 36 },
    { name: 'coarse 768px boundary', viewport: { width: 768, height: 900 }, hasTouch: true, rowHeight: 64, actionSize: 36 },
    { name: 'coarse 570px portal', viewport: { width: 570, height: 900 }, hasTouch: true, rowHeight: 64, actionSize: 36 },
    { name: 'coarse 769px narrow', viewport: { width: 769, height: 900 }, hasTouch: true, rowHeight: 44, actionSize: 36 },
    { name: 'coarse 915px compact', viewport: { width: 915, height: 900 }, hasTouch: true, rowHeight: 44, actionSize: 36 },
    { name: 'coarse 1024px compact', viewport: { width: 1024, height: 900 }, hasTouch: true, rowHeight: 44, actionSize: 36 },
    { name: 'coarse wide', viewport: { width: 1198, height: 900 }, hasTouch: true, rowHeight: 44, actionSize: 36 },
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
        if (scenario.hasTouch) {
          const width = scenario.viewport.width;
          expect(liveGeometry.tableHeaderTracksPx).toHaveLength(width >= 900 ? 6 : 5);
          expect(liveGeometry.firstRowMainTracksPx).toHaveLength(width > 768 ? width >= 900 ? 6 : 4 : 3);
          expect(liveGeometry.breadcrumbHeight).toBe(44);
          const table = await page1.locator('[data-file-table-viewport="true"]').evaluate(element => ({ scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }));
          expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth);
        }
        if (scenario.viewport.width === 570) {
          expect(liveGeometry.portalLabelsVisible).toEqual([true, true, true, true]);
          expect(liveGeometry.actionPortalHeight).toBe(101);
        }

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

      const desktopProof = await createDesktopSessionProof(rt.server.url);
      try {
        const preemptRes = await nativeJsonRequest(
          rt.server.url,
          'POST',
          '/api/instance/claim',
          { 'x-tsubasa-electron-proof': desktopProof },
          {
            instanceId: 'electron-preempt-e2e',
            ownerKind: 'electron',
          }
        );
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
      } finally {
        await deleteDesktopSessionProof(rt.server.url, desktopProof);
      }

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
        await expect(uploadPill.getByRole('button', { name: 'Pause upload' })).toBeVisible();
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
        await expect(uploadDialog.getByText('Cancelled', { exact: true })).toBeVisible();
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

        const retryBtn = uploadDialog.getByRole('button', { name: /Retry cancelled \(1\)/ });
        await expect(retryBtn).toBeVisible();
        await expect(uploadDialog.getByRole('button', { name: /Retry failed/ })).toHaveCount(0);
      } finally {
        rt.fakeDrive.releaseBarrier(barrierId);
      }

      const uploadResponsePromise = watchResponse(
        page,
        (res) => res.url().includes('/api/files/upload') && res.request().method() === 'POST'
      );
      await uploadDialog.getByRole('button', { name: /Retry cancelled \(1\)/ }).click();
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
      await expect(page.locator('[data-transfer-action="clear-finished-downloads"]')).toHaveCount(0);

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

  test('chunked upload pauses mid-file, appends a second batch, resumes from committed offset, and completes', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    seedAuthorizedAccount('acc-chunked', 'chunked@example.com', 'Chunked Account');

    const chunkPayload = Buffer.alloc(17 * 1024 * 1024, 0x42);
    const expectedChunkMd5 = crypto.createHash('md5').update(chunkPayload).digest('hex');
    const extraPayload = Buffer.from('appended while paused');

    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });

      const fileInput = page.locator('input[type="file"][multiple]:not([webkitdirectory])');
      await fileInput.setInputFiles({
        name: 'chunked-live.bin',
        mimeType: 'application/octet-stream',
        buffer: chunkPayload,
      });

      const uploadDialog = page.locator('dialog[open][aria-label="Upload files"]');
      await expect(uploadDialog).toBeVisible();
      await expect(uploadDialog.getByRole('button', { name: 'Start upload' })).toBeEnabled();

      const firstChunkBarrier = rt.fakeDrive.addBarrier({
        method: 'PUT',
        pathPrefix: '/upload/drive/v3/files',
        queryMatch: { uploadType: 'resumable' },
        once: true,
      });
      let secondChunkBarrier: string | null = null;

      let jobId = '';
      try {
        const initResponsePromise = watchResponse(
          page,
          (res) => res.url().endsWith('/api/transfers/upload') && res.request().method() === 'POST'
        );
        const firstChunkPromise = watchResponse(
          page,
          (res) => res.url().includes('/chunk') && res.request().method() === 'PUT'
        );

        await uploadDialog.getByRole('button', { name: 'Start upload' }).click();
        const initRes = await guard.race(initResponsePromise);
        expect(initRes.status()).toBe(201);
        const initBody = (await initRes.json()) as { jobId: string };
        jobId = initBody.jobId;

        await guard.race(rt.fakeDrive.waitForBarrierHit(firstChunkBarrier, 10_000));
        secondChunkBarrier = rt.fakeDrive.addBarrier({
          method: 'PUT',
          pathPrefix: '/upload/drive/v3/files',
          queryMatch: { uploadType: 'resumable' },
          once: true,
        });
        rt.fakeDrive.releaseBarrier(firstChunkBarrier);
        const firstChunkRes = await guard.race(firstChunkPromise);
        expect(firstChunkRes.status()).toBe(200);
        const firstChunkBody = (await firstChunkRes.json()) as { offsetBytes: number };
        expect(firstChunkBody.offsetBytes).toBe(8 * 1024 * 1024);

        await guard.race(rt.fakeDrive.waitForBarrierHit(secondChunkBarrier, 10_000));

        const pausePromise = watchResponse(
          page,
          (res) => res.url().endsWith(`/api/jobs/${jobId}/pause`) && res.request().method() === 'POST'
        );
        await uploadDialog.getByRole('button', { name: 'Pause chunked-live.bin' }).click();
        const pauseRes = await guard.race(pausePromise);
        expect(pauseRes.status()).toBe(200);

        await expect(uploadDialog.getByText('Paused', { exact: true })).toBeVisible();
        const uploadPill = page.locator('[data-transfer-activity-bar="true"] [data-transfer-pill="upload"]');
        await expect(uploadPill).toBeVisible();
        await expect(uploadPill.getByRole('button', { name: 'Resume upload' })).toBeVisible();

        await expect
          .poll(async () => {
            const state = await fetchDebugState();
            return {
              reservations: Object.keys(state.serverCore.inFlightAccountReservations),
              uploadPaths: state.drive.inFlightUploadPaths,
            };
          })
          .toEqual({ reservations: [], uploadPaths: [] });

        await uploadDialog.getByRole('button', { name: 'Close', exact: true }).click();
        await expect(uploadDialog).toBeHidden();
        await fileInput.setInputFiles({
          name: 'appended-live.txt',
          mimeType: 'text/plain',
          buffer: extraPayload,
        });
        await expect(uploadDialog).toBeVisible();
        await expect(uploadDialog.getByText('appended-live.txt', { exact: true })).toBeVisible();
        await expect(uploadPill).toBeVisible();

        const extraUploadPromise = watchResponse(
          page,
          (res) =>
            res.url().includes('/api/files/upload') &&
            res.url().includes('appended-live.txt') &&
            res.request().method() === 'POST'
        );
        await uploadDialog.getByRole('button', { name: 'Add to queue' }).click();
        expect((await guard.race(extraUploadPromise)).status()).toBe(200);
        await expect(uploadDialog.getByText('chunked-live.bin', { exact: true })).toBeVisible();
        await expect(uploadDialog.getByText('Paused', { exact: true })).toBeVisible();
      } finally {
        rt.fakeDrive.releaseBarrier(firstChunkBarrier);
        if (secondChunkBarrier) {
          rt.fakeDrive.releaseBarrier(secondChunkBarrier);
        }
      }

      const probePromise = watchResponse(
        page,
        (res) => res.url().includes(`/api/transfers/${jobId}/probe`) && res.request().method() === 'GET'
      );
      const resumedChunkPromise = watchResponse(
        page,
        (res) => res.url().includes(`/api/transfers/${jobId}/chunk`) && res.request().method() === 'PUT'
      );
      await uploadDialog.getByRole('button', { name: 'Resume chunked-live.bin' }).click();
      const probeRes = await guard.race(probePromise);
      expect(probeRes.status()).toBe(200);
      const probeBody = (await probeRes.json()) as { offsetBytes: number };
      expect(probeBody.offsetBytes).toBeGreaterThanOrEqual(8 * 1024 * 1024);
      expect(probeBody.offsetBytes).toBeLessThan(chunkPayload.byteLength);

      const resumedChunkRes = await guard.race(resumedChunkPromise);
      expect(resumedChunkRes.status()).toBe(200);
      const resumedChunkBody = (await resumedChunkRes.json()) as { status: string; offsetBytes: number };
      expect(resumedChunkBody.offsetBytes).toBeGreaterThan(probeBody.offsetBytes);

      await expect(uploadDialog.getByRole('button', { name: 'Close', exact: true })).toBeVisible({
        timeout: 15_000,
      });

      await expect(uploadDialog.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
      await uploadDialog.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(uploadDialog).toBeHidden();

      const rows = rt.env.sqlite
        .prepare('SELECT name, size_bytes, hash, drive_file_id FROM files WHERE name IN (?, ?) ORDER BY name')
        .all('appended-live.txt', 'chunked-live.bin') as Array<{
        name: string;
        size_bytes: number;
        hash: string | null;
        drive_file_id: string;
      }>;
      expect(rows).toHaveLength(2);
      expect(rows[0]?.name).toBe('appended-live.txt');
      expect(rows[1]?.name).toBe('chunked-live.bin');
      expect(rows[1]?.size_bytes).toBe(chunkPayload.byteLength);
      expect(rows[1]?.hash).toBe(expectedChunkMd5);
      expect(rt.fakeDrive.getFile(rows[1].drive_file_id)?.content.equals(chunkPayload)).toBe(true);

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('open upload drawer shows counted ghosts, preserves allocation on append, and accepts another batch from completed transfers', async ({ browser }) => {
    const rt = requireRuntime();
    seedBrowserPoolAccount('acc-append-a', 'append-a@example.com', 'Append A');
    seedBrowserPoolAccount('acc-append-b', 'append-b@example.com', 'Append B');
    const initial = { name: 'append-original.txt', content: 'original allocation must survive' };
    const additions = Array.from({ length: 4 }, (_, index) => ({ name: `append-extra-${index}.txt`, content: `extra payload ${index}` }));
    const final = { name: 'append-after-complete.txt', content: 'new draft after completed transfers' };
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });
      await page.locator('input[type="file"][multiple]:not([webkitdirectory])').setInputFiles({
        name: initial.name, mimeType: 'text/plain', buffer: Buffer.from(initial.content),
      });
      const drawer = page.locator('dialog[open][aria-label="Upload files"]');
      await expect(drawer.getByRole('heading', { name: 'Upload & allocation' })).toBeVisible();
      await expect(drawer.getByRole('button', { name: 'Start upload', exact: true })).toBeEnabled();
      const allocation = drawer.getByRole('combobox', { name: `Select target drive for /${initial.name}`, exact: true });
      await allocation.selectOption('acc-append-b');
      await expect(allocation).toHaveValue('acc-append-b');
      await dispatchUploadDrawerDrag(page, 'dragenter', additions);
      await dispatchUploadDrawerDrag(page, 'dragover', additions);
      const tray = drawer.locator('[data-upload-ghost-tray="true"]');
      await expect(tray).toBeVisible();
      const ghosts = tray.locator('[data-upload-ghost-card="true"]');
      await expect(ghosts).toHaveCount(4);
      await expect(ghosts.first()).toHaveCSS('filter', 'blur(1.5px)');
      await expect(ghosts.first()).toHaveAttribute('aria-hidden', 'true');
      await expect(ghosts.first()).toHaveAttribute('inert', '');
      await expect(tray).not.toContainText('Drop to add');
      await expect(tray).not.toContainText(/\+\d+ more/);
      await dispatchUploadDrawerDrag(page, 'dragover', additions, true);
      await expect(ghosts).toHaveCount(1);
      await dispatchUploadDrawerDrag(page, 'dragover', additions);
      await expect(ghosts).toHaveCount(4);
      await expect(page.getByRole('heading', { name: 'Drop files to upload', exact: true })).toBeHidden();
      await dispatchUploadDrawerDrag(page, 'drop', additions);
      await expect(tray).toBeHidden();
      for (const file of [initial, ...additions]) await expect(drawer.getByText(file.name, { exact: true })).toBeVisible();
      await expect(allocation).toHaveValue('acc-append-b');
      await expect(drawer.getByRole('button', { name: 'Start upload', exact: true })).toBeEnabled();
      await drawer.getByRole('button', { name: 'Start upload', exact: true }).click();
      await expect(drawer.getByText('Complete', { exact: true })).toHaveCount(5, { timeout: 20000 });
      await expect(drawer.getByRole('heading', { name: 'Upload queue', exact: true })).toBeVisible();
      await dispatchUploadDrawerDrag(page, 'drop', [final]);
      await expect(drawer.getByRole('heading', { name: 'Upload & allocation', exact: true })).toBeVisible();
      await expect(drawer.getByText(final.name, { exact: true })).toBeVisible();
      await expect(drawer.getByRole('button', { name: 'Add to queue', exact: true })).toBeEnabled();
      expect(rt.env.sqlite.prepare('SELECT count(*) AS count FROM files').get()).toEqual({ count: 5 });
      await drawer.getByRole('button', { name: 'Add to queue', exact: true }).click();
      await expect(drawer.getByText('Complete', { exact: true })).toHaveCount(6, { timeout: 20000 });
      const rows = rt.env.sqlite.prepare('SELECT name, account_id AS accountId, drive_file_id AS driveFileId, hash FROM files ORDER BY name')
        .all() as Array<{ name: string; accountId: string; driveFileId: string; hash: string }>;
      expect(rows.map((row) => row.name)).toEqual([initial, ...additions, final].map((file) => file.name).sort());
      expect(rows.find((row) => row.name === initial.name)?.accountId).toBe('acc-append-b');
      for (const file of [initial, ...additions, final]) {
        const row = rows.find((item) => item.name === file.name);
        expect(row, `Missing persisted ${file.name}`).toBeDefined();
        if (!row) throw new Error(`Missing persisted ${file.name}`);
        expect(row.hash).toBe(crypto.createHash('md5').update(file.content).digest('hex'));
        expect(rt.fakeDrive.getFile(row.driveFileId)?.content.toString()).toBe(file.content);
      }
      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('sidebar Find leaves files unchanged while bulk enable-disable preserves selection and only empty accounts move pools', async ({ browser }) => {
    const rt = requireRuntime();
    const alpha = seedBrowserPoolAccount('acc-bulk-alpha', 'alpha@example.com', 'Bulk Alpha');
    seedBrowserPoolAccount('acc-bulk-beta', 'beta@example.com', 'Bulk Beta');
    const content = Buffer.from('carry this file without copying');
    seedSyncedFile({ id: 'bulk-carry', driveFileId: 'drv-bulk-carry', account: alpha, virtualPath: '/bulk-carry.txt', content });
    const created = await fetch(`${rt.server.url}/api/pools`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bulk destination' }),
    });
    expect(created.status).toBe(201);
    const destination = await created.json() as { id: number };
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });
      const fileRow = page.locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'bulk-carry.txt' });
      await expect(fileRow).toBeVisible();
      const find = page.getByRole('textbox', { name: 'Find accounts', exact: true });
      const cardMove = page.getByRole('button', { name: 'Move pool', exact: true });
      await find.fill('alpha');
      await expect(page.getByText('Bulk Alpha', { exact: true })).toBeVisible();
      await expect(cardMove).toHaveCount(0);
      await find.fill('beta');
      await expect(cardMove).toBeEnabled();
      await find.clear();
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      const bar = page.getByRole('region', { name: 'Bulk account actions' });
      await expect(page.getByRole('button', { name: 'Done', exact: true })).toHaveCount(1);
      await expect(bar.getByRole('button', { name: 'Done', exact: true })).toHaveCount(0);
      await bar.getByRole('button', { name: 'Select all', exact: true }).click();
      await expect(find).toHaveAttribute('placeholder', 'Find accounts...');
      await find.fill('alpha');
      await expect(page.getByRole('checkbox', { name: 'Select Bulk Alpha', exact: true })).toHaveAttribute('aria-checked', 'true');
      await expect(page.getByRole('checkbox', { name: 'Select Bulk Beta', exact: true })).toHaveCount(0);
      await expect(bar).toContainText('2 selected (1 hidden)');
      await expect(fileRow).toBeVisible();
      await find.fill('no-such-account');
      await expect(page.getByRole('checkbox', { name: /^Select Bulk / })).toHaveCount(0);
      await expect(fileRow).toBeVisible();
      await find.fill('');
      await bar.getByRole('button', { name: 'Disable', exact: true }).click();
      await expect.poll(() => rt.env.sqlite.prepare('SELECT count(*) AS count FROM accounts WHERE is_disabled = 1').get()).toEqual({ count: 2 });
      await expect(bar.getByRole('button', { name: 'Enable', exact: true })).toBeEnabled();
      await expect(page.getByRole('checkbox', { name: /^Select Bulk /, checked: true })).toHaveCount(2);
      await expect(fileRow).toBeVisible();
      await bar.getByRole('button', { name: 'Enable', exact: true }).click();
      await expect.poll(() => rt.env.sqlite.prepare('SELECT count(*) AS count FROM accounts WHERE is_disabled = 0').get()).toEqual({ count: 2 });
      await expect(bar.getByRole('button', { name: 'Disable', exact: true })).toBeEnabled();
      await expect(page.getByRole('checkbox', { name: /^Select Bulk /, checked: true })).toHaveCount(2);
      await expect(bar.getByRole('button', { name: 'Dismiss bulk status' })).toHaveCount(0);
      await expect(bar.getByRole('status')).toHaveCount(1);
      await page.getByRole('checkbox', { name: 'Select Bulk Beta', exact: true }).click();
      await expect(bar.getByRole('button', { name: 'Move pool', exact: true })).toBeDisabled();
      await page.getByRole('checkbox', { name: 'Select Bulk Alpha', exact: true }).click();
      await page.getByRole('checkbox', { name: 'Select Bulk Beta', exact: true }).click();
      await bar.getByRole('button', { name: 'Move pool', exact: true }).click();
      const modal = page.getByRole('dialog', { name: 'Move accounts to pool', exact: true });
      await modal.getByRole('combobox', { name: 'Destination pool' }).selectOption(String(destination.id));
      await expect(modal.getByRole('button', { name: 'Move 1 account', exact: true })).toBeEnabled();
      const moved = watchResponse(page, (response) => response.url().endsWith('/api/accounts/acc-bulk-beta/pool') && response.request().method() === 'POST');
      await modal.getByRole('button', { name: 'Move 1 account', exact: true }).click();
      const moveResponse = await guard.race(moved);
      expect(moveResponse.status()).toBe(200);
      expect(moveResponse.request().postDataJSON()).toEqual({ poolId: destination.id });
      await expect(modal).toBeHidden({ timeout: 20000 });
      expect(rt.env.sqlite.prepare('SELECT id, pool_id AS poolId, is_disabled AS disabled FROM accounts ORDER BY id').all()).toEqual([
        { id: alpha.id, poolId: 1, disabled: 0 },
        { id: 'acc-bulk-beta', poolId: destination.id, disabled: 0 },
      ]);
      expect(rt.env.sqlite.prepare('SELECT pool_id AS poolId, account_id AS accountId, drive_file_id AS driveFileId FROM files WHERE id = ?').get('bulk-carry'))
        .toEqual({ poolId: 1, accountId: alpha.id, driveFileId: 'drv-bulk-carry' });
      expect(rt.fakeDrive.getFile('drv-bulk-carry')?.content.equals(content)).toBe(true);
      await page.getByRole('combobox', { name: 'Select active storage pool' }).selectOption(String(destination.id));
      await expect(fileRow).toBeHidden();
      await page.getByRole('combobox', { name: 'Select active storage pool' }).selectOption('1');
      await expect(fileRow).toBeVisible();
      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('bulk removal blocks zero receivers and tracks queued 202 evacuation while excluding every selected receiver', async ({ browser }) => {
    const rt = requireRuntime();
    const accounts = [
      seedBrowserPoolAccount('acc-remove-a', 'remove-a@example.com', 'Remove A'),
      seedBrowserPoolAccount('acc-remove-b', 'remove-b@example.com', 'Remove B'),
      seedBrowserPoolAccount('acc-receiver', 'receiver@example.com', 'Receiver'),
    ];
    for (const [index, account] of accounts.entries()) {
      seedSyncedFile({ id: `remove-file-${index}`, driveFileId: `drv-remove-${index}`, account,
        virtualPath: `/remove-${index}.txt`, content: Buffer.from(`retained content ${index}`) });
    }
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    let barrier: string | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      const bar = page.getByRole('region', { name: 'Bulk account actions' });
      await bar.getByRole('button', { name: 'Select all', exact: true }).click();
      await bar.getByRole('button', { name: 'Remove', exact: true }).click();
      const modal = page.getByRole('dialog', { name: 'Remove accounts', exact: true });
      await expect(modal.getByText(/No other active account available/)).toHaveCount(3);
      await expect(modal.getByRole('button', { name: 'Remove 0 accounts', exact: true })).toBeDisabled();
      expect(rt.env.sqlite.prepare('SELECT count(*) AS count FROM transfer_jobs WHERE kind = ?').get('account_evacuate')).toEqual({ count: 0 });
      await modal.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(modal).toBeHidden();
      await page.getByRole('checkbox', { name: 'Select Receiver', exact: true }).click();
      await expect(bar).toContainText('2 selected');
      await bar.getByRole('button', { name: 'Remove', exact: true }).click();
      await expect(modal.getByRole('button', { name: 'Remove 2 accounts', exact: true })).toBeEnabled();
      const copyRule = { method: 'POST', pathRegex: '/drive/v3/files/[^/]+/copy(?:\\?|$)', once: true };
      barrier = rt.fakeDrive.addBarrier(copyRule);
      const queued = watchResponse(page, (response) => response.url().endsWith('/api/accounts/acc-remove-a/evacuate') && response.request().method() === 'POST');
      await modal.getByRole('button', { name: 'Remove 2 accounts', exact: true }).click();
      const response = await guard.race(queued);
      expect(response.status()).toBe(202);
      expect(response.request().postDataJSON()).toEqual({ removeAfter: true, excludeAccountIds: ['acc-remove-a', 'acc-remove-b'] });
      const result = await response.json() as { queued: boolean; jobId: string; removed: boolean };
      expect(result.queued).toBe(true);
      expect(result.removed).toBe(false);
      expect(result.jobId).toEqual(expect.any(String));
      await guard.race(rt.fakeDrive.waitForBarrierHit(barrier, 10000));
      expect(rt.env.sqlite.prepare('SELECT count(*) AS count FROM accounts').get()).toEqual({ count: 3 });
      expect(rt.env.sqlite.prepare('SELECT DISTINCT target_account_id AS accountId FROM transfer_job_items WHERE job_id = ?').all(result.jobId))
        .toEqual([{ accountId: 'acc-receiver' }]);
      await expect(modal.getByRole('button', { name: 'Hide progress', exact: true })).toBeVisible();
      const announcement = modal.getByRole('status').filter({ hasText: 'remove-a@example.com' });
      await expect(announcement).toContainText('Removal started');
      rt.fakeDrive.releaseBarrier(barrier);
      barrier = rt.fakeDrive.addBarrier(copyRule);
      await guard.race(rt.fakeDrive.waitForBarrierHit(barrier, 15000));
      await expect(announcement).toHaveText('remove-a@example.com. Account removed. remove-b@example.com. Removal started.');
      rt.fakeDrive.releaseBarrier(barrier);
      await expect(modal).toBeHidden({ timeout: 30000 });
      expect(rt.env.sqlite.prepare('SELECT id FROM accounts').all()).toEqual([{ id: 'acc-receiver' }]);
      expect(rt.env.sqlite.prepare('SELECT status, failed_items AS failed FROM transfer_jobs WHERE kind = ? ORDER BY account_id').all('account_evacuate'))
        .toEqual([{ status: 'completed', failed: 0 }, { status: 'completed', failed: 0 }]);
      const files = rt.env.sqlite.prepare('SELECT id, account_id AS accountId, drive_file_id AS driveFileId FROM files ORDER BY id').all() as
        Array<{ id: string; accountId: string; driveFileId: string }>;
      expect(files.map(({ id, accountId }) => ({ id, accountId }))).toEqual([0, 1, 2].map((index) => ({ id: `remove-file-${index}`, accountId: 'acc-receiver' })));
      for (const [index, file] of files.entries()) expect(rt.fakeDrive.getFile(file.driveFileId)?.content.toString()).toBe(`retained content ${index}`);
      guard.assertNoErrors();
    } finally {
      if (barrier) rt.fakeDrive.releaseBarrier(barrier);
      guard?.dispose();
      await context.close();
    }
  });

  async function startHiddenRemoval(page: Page, guard: PageErrorGuard, source: SeededAccount, barrier: string) {
    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: `Select ${source.handle.displayName}`, exact: true }).click();
    const bar = page.getByRole('region', { name: 'Bulk account actions' });
    await bar.getByRole('button', { name: 'Remove', exact: true }).click();
    const modal = page.getByRole('dialog', { name: 'Remove accounts' });
    const queued = watchResponse(page, (response) => response.url().endsWith(`/api/accounts/${source.id}/evacuate`));
    await modal.getByRole('button', { name: 'Remove 1 account', exact: true }).click();
    const response = await guard.race(queued);
    expect(response.status()).toBe(202);
    const { jobId } = await response.json() as { jobId: string };
    await guard.race(requireRuntime().fakeDrive.waitForBarrierHit(barrier, 10000));
    await expect(modal.getByRole('status').filter({ hasText: source.handle.email })).toContainText('Removal started');
    await modal.getByRole('button', { name: 'Hide progress' }).click();
    await expect(modal).toBeHidden();
    return jobId;
  }

  test('mobile removal waits for the upload drawer to close and announces outside the closed sidebar', async ({ browser }) => {
    const rt = requireRuntime();
    const source = seedBrowserPoolAccount('acc-mobile', 'mobile@example.com', 'Mobile source');
    seedBrowserPoolAccount('acc-receiver', 'receiver@example.com', 'Receiver');
    seedSyncedFile({ id: 'mobile-file', driveFileId: 'drv-mobile', account: source,
      virtualPath: '/mobile.txt', content: Buffer.from('retained') });
    const context = await browser.newContext({ viewport: MOBILE_VIEWPORT, hasTouch: true });
    const barrier = rt.fakeDrive.addBarrier({ method: 'POST', pathRegex: '/drive/v3/files/[^/]+/copy(?:\\?|$)', once: true });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });
      await page.getByRole('button', { name: 'Toggle navigation drawer' }).click();
      const sidebar = page.locator('#mobile-sidebar-dialog');
      await expect(sidebar).toBeVisible();
      const jobId = await startHiddenRemoval(page, guard, source, barrier);
      await sidebar.getByRole('button', { name: 'Done', exact: true }).click();
      await page.keyboard.press('Escape');
      await expect(sidebar).toHaveJSProperty('open', false);
      const showRemovals = page.getByText('Show removals', { exact: true });
      await expect(showRemovals).toBeVisible();
      await page.locator('input[type="file"][multiple]:not([webkitdirectory])').setInputFiles({
        name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft'),
      });
      const drawer = page.locator('dialog[data-tsubasa-dialog="drawer-sheet"][open][aria-label="Upload files"]');
      await expect(drawer).toBeVisible();
      rt.fakeDrive.releaseBarrier(barrier);
      await expect(showRemovals).toHaveCount(0, { timeout: 30000 });
      expect(rt.env.sqlite.prepare('SELECT status FROM transfer_jobs WHERE id = ?').get(jobId))
        .toEqual({ status: 'completed' });
      await expect(drawer).toBeVisible();
      const completion = `${source.handle.email}. Account removed.`;
      await expect(page.getByRole('status', { includeHidden: true }).filter({ hasText: completion })).toHaveCount(0);
      await drawer.getByRole('button', { name: 'Close upload drawer' }).click();
      await expect(drawer).toHaveCount(0);
      const announcement = page.getByRole('status').filter({ hasText: completion });
      await expect(announcement).toHaveText(completion);
      await expect(announcement).toHaveAttribute('aria-live', 'polite');
      await expect(announcement).toHaveAttribute('aria-atomic', 'true');
      await expect(sidebar).toHaveJSProperty('open', false);
      await expect(sidebar.getByRole('status', { includeHidden: true }).filter({ hasText: completion })).toHaveCount(0);
      guard.assertNoErrors();
    } finally {
      rt.fakeDrive.releaseBarrier(barrier);
      guard?.dispose();
      await context.close();
    }
  });

  test('queued removal settles after switching pools without rechecking the source pool or clearing a new selection', async ({ browser }) => {
    const rt = requireRuntime();
    const source = seedBrowserPoolAccount('acc-leaving', 'leaving@example.com', 'Leaving');
    seedBrowserPoolAccount('acc-receiver', 'receiver@example.com', 'Receiver');
    seedSyncedFile({ id: 'retained', driveFileId: 'drv-retained', account: source,
      virtualPath: '/retained.txt', content: Buffer.from('retained') });
    const created = await fetch(`${rt.server.url}/api/pools`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Other pool' }),
    });
    expect(created.status).toBe(201);
    const other = await created.json() as { id: number };
    seedAuthorizedAccount('acc-other', 'other@example.com', 'Other account', other.id);
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    const barrier = rt.fakeDrive.addBarrier({ method: 'POST', pathRegex: '/drive/v3/files/[^/]+/copy(?:\\?|$)', once: true });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });
      const jobId = await startHiddenRemoval(page, guard, source, barrier);
      const pools = page.getByRole('combobox', { name: 'Select active storage pool' });
      await pools.selectOption(String(other.id));
      await page.getByRole('button', { name: 'Select', exact: true }).click();
      const otherCheckbox = page.getByRole('checkbox', { name: 'Select Other account' });
      await otherCheckbox.click();
      const bar = page.getByRole('region', { name: 'Bulk account actions' });
      const disable = bar.getByRole('button', { name: 'Disable', exact: true });
      await expect(disable).toBeDisabled();
      await page.getByRole('button', { name: 'New folder', exact: true }).click();
      const newFolder = page.getByRole('dialog', { name: 'New folder', exact: true });
      await expect(newFolder).toBeVisible();
      const refreshedPools: string[] = [];
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (url.pathname === '/api/accounts/pool') refreshedPools.push(url.searchParams.get('poolId') ?? '');
      });
      rt.fakeDrive.releaseBarrier(barrier);
      await expect.poll(() => refreshedPools, { timeout: 30000 }).toEqual([String(other.id)]);
      await expect(page.getByRole('status', { includeHidden: true }).filter({ hasText: 'leaving@example.com' })).toHaveCount(0);
      await newFolder.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(disable).toBeEnabled();
      await expect(otherCheckbox).toBeChecked();
      expect(refreshedPools).toEqual([String(other.id)]);
      await expect(page.getByRole('status').filter({ hasText: 'leaving@example.com' })).toContainText('Account removed');
      expect(rt.env.sqlite.prepare('SELECT status FROM transfer_jobs WHERE id = ?').get(jobId))
        .toEqual({ status: 'completed' });
      expect(rt.env.sqlite.prepare('SELECT account_id AS accountId FROM files WHERE id = ?').get('retained'))
        .toEqual({ accountId: 'acc-receiver' });
      await pools.selectOption('1');
      await expect(page.getByText('Receiver', { exact: true })).toBeVisible();
      await expect(page.getByText('Leaving', { exact: true })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Show removals' })).toHaveCount(0);
      guard.assertNoErrors();
    } finally {
      rt.fakeDrive.releaseBarrier(barrier);
      guard?.dispose();
      await context.close();
    }
  });

  test('Retry failed retries only failed items and leaves explicitly cancelled items untouched', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    seedAuthorizedAccount('acc-mixed', 'mixed@example.com', 'Mixed Account');

    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page, {
        allowedServerErrorUrls: [/will-fail\.txt/],
        allowedConsoleErrors: [/Failed to load resource.*500/],
      });

      let failOnce = true;
      await page.route('**/api/files/upload**', async (route) => {
        if (failOnce && route.request().url().includes('will-fail.txt')) {
          failOnce = false;
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Injected failure' }),
          });
          return;
        }
        await route.continue();
      });

      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });

      const fileInput = page.locator('input[type="file"][multiple]:not([webkitdirectory])');
      await fileInput.setInputFiles([
        { name: 'will-fail.txt', mimeType: 'text/plain', buffer: Buffer.from('retry me') },
        { name: 'will-cancel.txt', mimeType: 'text/plain', buffer: Buffer.from('stay cancelled') },
      ]);

      const uploadDialog = page.locator('dialog[open][aria-label="Upload files"]');
      await expect(uploadDialog).toBeVisible();

      const cancelBarrier = rt.fakeDrive.addBarrier({
        method: 'POST',
        pathPrefix: '/upload/drive/v3/files',
        once: true,
      });

      try {
        await uploadDialog.getByRole('button', { name: 'Start upload' }).click();
        await expect(uploadDialog.getByText('Injected failure')).toBeVisible();
        await guard.race(rt.fakeDrive.waitForBarrierHit(cancelBarrier, 10_000));
        await uploadDialog.getByRole('button', { name: 'Cancel will-cancel.txt' }).click();
        await expect(uploadDialog.getByText('Cancelled', { exact: true })).toBeVisible();
      } finally {
        rt.fakeDrive.releaseBarrier(cancelBarrier);
      }

      const uploadPill = page.locator('[data-transfer-activity-bar="true"] [data-transfer-pill="upload"]');
      await expect(uploadPill.getByRole('button', { name: 'Retry failed uploads' })).toBeVisible();
      const retryFailedBtn = uploadDialog.getByRole('button', { name: 'Retry failed (1)' });
      await expect(retryFailedBtn).toBeVisible();

      const retryResPromise = watchResponse(
        page,
        (res) =>
          res.url().includes('/api/files/upload') &&
          res.url().includes('will-fail.txt') &&
          res.request().method() === 'POST'
      );
      await retryFailedBtn.click();
      expect((await guard.race(retryResPromise)).status()).toBe(200);

      await expect(uploadDialog.getByText('Complete', { exact: true })).toBeVisible();
      await expect(uploadDialog.getByText('Cancelled', { exact: true })).toBeVisible();
      const dbNames = (
        rt.env.sqlite
          .prepare('SELECT name FROM files WHERE name IN (?, ?)')
          .all('will-fail.txt', 'will-cancel.txt') as Array<{ name: string }>
      ).map((r) => r.name);
      expect(dbNames).toEqual(['will-fail.txt']);

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('MoveFilesModal header X hides failed job while footer Dismiss clears the pill', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    const accA = seedAuthorizedAccount('acc-mv-src', 'mv-src@example.com', 'Move Source');
    const accB = seedAuthorizedAccount('acc-mv-dst', 'mv-dst@example.com', 'Move Dest');

    seedSyncedFile({
      id: 'file-mv-fail',
      account: accA,
      driveFileId: 'drv-mv-fail',
      virtualPath: '/fail-move.txt',
      content: Buffer.from('move failure payload'),
      mimeType: 'text/plain',
    });

    rt.fakeDrive.addFault({
      method: 'POST',
      pathPrefix: '/drive/v3/files/drv-mv-fail/copy',
      status: 403,
      reason: 'forbidden',
      message: 'Forbidden copy',
      once: true,
    });

    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });

      await page.getByRole('checkbox', { name: 'Select file fail-move.txt' }).click();
      await page
        .locator('button[title="Move selected files to another account"]')
        .filter({ hasText: 'Move Source' })
        .click();

      const moveDialog = page.locator('dialog[open]');
      await moveDialog.getByLabel('Target storage account').selectOption(accB.id);
      await moveDialog.getByRole('button', { name: 'Move files' }).click();

      await expect(moveDialog.getByRole('alert')).toContainText('failed to move');
      const movePill = page.locator('[data-transfer-activity-bar="true"] [data-transfer-pill="move"]');
      await expect(movePill).toBeVisible();

      await moveDialog.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(moveDialog).toBeHidden();
      await expect(movePill).toBeVisible();

      await movePill.click();
      await expect(moveDialog).toBeVisible();
      await moveDialog.getByRole('button', { name: 'Dismiss', exact: true }).click();
      await expect(moveDialog).toBeHidden();
      await expect(page.locator('[data-transfer-activity-bar="true"]')).toHaveCount(0);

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
    let electronDesktopProof: string | null = null;
    let electronGuard: PageErrorGuard | undefined;
    try {
      const proof = await createDesktopSessionProof(rt.server.url);
      electronDesktopProof = proof;
      await electronContext.route('**/api/instance/*', async (route) => {
        await route.continue({
          headers: {
            ...route.request().headers(),
            'x-tsubasa-electron-proof': proof,
          },
        });
      });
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
          getUiVisible(): boolean {
            return true;
          },
          onUiVisibilityChanged() {
            return () => {};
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
      try {
        await electronContext.close();
      } finally {
        if (electronDesktopProof) {
          await deleteDesktopSessionProof(rt.server.url, electronDesktopProof);
        }
      }
    }
  });

  test('renders standalone /lan control view over GhostWorkspaceBackdrop without acquiring a lease or header button', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    seedAuthorizedAccount('acc-lan-view', 'lan-view@example.com', 'LAN View Account');

    const workspaceContext = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let workspaceGuard: PageErrorGuard | undefined;
    let workspaceLeaseId: string | null = null;
    try {
      const workspacePage = await workspaceContext.newPage();
      workspaceGuard = attachPageErrorGuards(workspacePage);
      await workspaceGuard.race(workspacePage.goto(rt.server.url));
      await waitForWorkspaceIdle(workspacePage, { errorGuard: workspaceGuard });
      await expect(
        workspacePage.locator('header').getByRole('button', { name: /LAN access|Mobile browser access/i })
      ).toHaveCount(0);
      workspaceLeaseId = (await fetchDebugState()).serverCore.activeInstanceLease?.instanceId ?? null;
      expect(workspaceLeaseId).not.toBeNull();
      workspaceGuard.assertNoErrors();
    } finally {
      workspaceGuard?.dispose();
      await workspaceContext.close();
      if (workspaceLeaseId) {
        await nativeJsonRequest(
          rt.server.url,
          'POST',
          '/api/instance/release',
          {},
          { instanceId: workspaceLeaseId }
        ).catch(() => {});
      }
    }

    await expect.poll(async () => (await fetchDebugState()).serverCore.activeInstanceLease).toBeNull();

    const preClaim = await nativeJsonRequest(
      rt.server.url,
      'POST',
      '/api/instance/claim',
      {},
      { instanceId: 'existing-lease-holder', ownerKind: 'browser' }
    );
    expect(preClaim.status).toBe(200);

    const lanContext = await browser.newContext({
      viewport: DESKTOP_VIEWPORT,
      hasTouch: true,
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    let lanGuard: PageErrorGuard | undefined;
    const instanceRequests: string[] = [];
    try {
      const lanPage = await lanContext.newPage();
      lanGuard = attachPageErrorGuards(lanPage);
      lanPage.on('request', (req) => {
        if (req.url().includes('/api/instance/')) {
          instanceRequests.push(req.url());
        }
      });

      await lanGuard.race(lanPage.goto(`${rt.server.url}/lan#pair=11223344&keep=1`));
      const dialog = lanPage.locator('dialog[open]');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('heading', { name: 'Mobile browser access' })).toBeVisible();
      await expect.poll(() => lanPage.evaluate(() => window.location.hash)).toBe('#keep=1');

      await lanPage.evaluate(() => {
        window.location.hash = '#pair=55667788&keep=2';
      });
      await expect.poll(() => lanPage.evaluate(() => window.location.hash)).toBe('#keep=2');

      const preservedStateResult = await lanPage.evaluate(() => {
        const nextHref = `${window.location.pathname}${window.location.search}#pair=99887766&keep=3`;
        window.history.replaceState({ lanState: 'preserved' }, '', nextHref);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        return {
          hash: window.location.hash,
          state: window.history.state as { lanState?: string } | null,
        };
      });
      expect(preservedStateResult.hash).toBe('#keep=3');
      expect(preservedStateResult.state).toEqual({ lanState: 'preserved' });
      for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 900 }]) {
        await lanPage.setViewportSize(viewport);
        await expect(dialog).not.toHaveAttribute('data-mobile-fullscreen');
        const geometry = await dialog.evaluate(element => {
          const rect = element.getBoundingClientRect();
          const surface = element.firstElementChild;
          if (!(surface instanceof HTMLElement)) throw new Error('Missing LAN modal surface');
          const style = getComputedStyle(surface);
          return {
            width: rect.width, height: rect.height, borderRadius: style.borderRadius, borderWidth: style.borderWidth,
            centerX: rect.left + rect.width / 2, centerY: rect.top + rect.height / 2,
          };
        });
        expect(geometry.width).toBeLessThanOrEqual(viewport.width - 24 + 1);
        expect(geometry.height).toBeLessThanOrEqual(viewport.height - 24 + 1);
        expect(geometry.borderRadius).toBe('8px');
        expect(geometry.borderWidth).toBe('1px');
        expect(geometry.centerX).toBeCloseTo(viewport.width / 2, 0);
        expect(geometry.centerY).toBeCloseTo(viewport.height / 2, 0);
      }
      await lanPage.setViewportSize(DESKTOP_VIEWPORT);
      await expect(lanPage).toHaveTitle('Mobile browser access · Tsubasa~ Cloud');

      const backdrop = lanPage.locator('[data-theme] > div[aria-hidden="true"]');
      await expect(backdrop).toBeVisible();
      const backdropStyle = await backdrop.evaluate((el) => {
        const computed = getComputedStyle(el);
        return { pointerEvents: computed.pointerEvents, filter: computed.filter };
      });
      expect(backdropStyle.pointerEvents).toBe('none');
      expect(backdropStyle.filter).toContain('blur(');

      await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toHaveCount(0);
      await expect(dialog.getByText('You can close this tab.')).toHaveCount(0);
      await expect(
        dialog.getByText('Mobile browser access stays on until you turn it off or stop Tsubasa~.')
      ).toHaveCount(0);
      await lanPage.keyboard.press('Escape');
      await expect(dialog).toBeVisible();

      expect(instanceRequests).toEqual([]);
      expect((await fetchDebugState()).serverCore.activeInstanceLease?.instanceId).toBe(
        'existing-lease-holder'
      );

      await dialog.getByRole('button', { name: 'Turn on', exact: true }).click();
      await expect(dialog.getByText('Mobile browser access is on', { exact: true })).toBeVisible();
      await expect(
        dialog.getByText('Mobile browser access stays on until you turn it off or stop Tsubasa~.', {
          exact: true,
        })
      ).toBeVisible();
      await expect(dialog.getByText('You can close this tab.')).toHaveCount(0);

      await dialog.getByRole('button', { name: 'Generate code', exact: true }).click();
      const copyCodeBtn = dialog.getByRole('button', { name: 'Copy pairing code' });
      await expect(copyCodeBtn).toBeVisible();
      await expect(copyCodeBtn).toHaveAttribute('aria-label', /^Copy pairing code \d{8}$/);
      await copyCodeBtn.click();
      await expect(dialog.getByRole('status')).toHaveText('Copied');
      const lanStatus = (await (await fetch(`${rt.server.url}/api/lan/status`)).json()) as {
        addresses: string[];
      };
      expect(lanStatus.addresses.length).toBeGreaterThanOrEqual(1);
      const copyLinkButtons = dialog.getByRole('button', { name: /Copy pairing link .*#pair=\d{8}/ });
      await expect(copyLinkButtons).toHaveCount(lanStatus.addresses.length);
      await expect(copyLinkButtons.first()).toBeVisible();

      await dialog.getByRole('button', { name: 'Turn off', exact: true }).click();
      await expect(dialog.getByText('Mobile browser access is off', { exact: true })).toBeVisible();
      await expect(
        dialog.getByText('Mobile browser access stays on until you turn it off or stop Tsubasa~.')
      ).toHaveCount(0);

      lanGuard.assertNoErrors();
    } finally {
      await nativeJsonRequest(
        rt.server.url,
        'POST',
        '/api/lan/config',
        {},
        { enabled: false }
      ).catch(() => {});
      await nativeJsonRequest(
        rt.server.url,
        'POST',
        '/api/instance/release',
        {},
        { instanceId: 'existing-lease-holder' }
      ).catch(() => {});
      lanGuard?.dispose();
      await lanContext.close();
    }
  });

  test('overlapping silent /api/lan/status refresh clears loading state and drops stale initial response', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let firstSeenResolve!: () => void;
    const firstSeen = new Promise<void>((resolve) => {
      firstSeenResolve = resolve;
    });
    let statusCalls = 0;

    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await page.route('**/api/lan/status', async (route) => {
        statusCalls += 1;
        if (statusCalls === 1) {
          firstSeenResolve();
          await staleGate;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              enabled: true,
              lanAvailable: true,
              port: 49999,
              isLoopback: true,
              paired: true,
              addresses: ['http://192.0.2.1:49999'],
              sessionCount: 1,
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            enabled: false,
            lanAvailable: true,
            port: null,
            isLoopback: true,
            paired: true,
            addresses: [],
            sessionCount: 0,
          }),
        });
      });

      await guard.race(page.goto(`${rt.server.url}/lan`));
      await guard.race(firstSeen);

      const dialog = page.locator('dialog[open]');
      await expect(dialog).toBeVisible();
      const secondResponse = watchResponse(
        page,
        (res) => res.url().endsWith('/api/lan/status') && res.request().method() === 'GET'
      );
      await page.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await guard.race(secondResponse);

      await expect(dialog.getByText('Mobile browser access is off', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();

      const staleResponse = watchResponse(
        page,
        (res) => res.url().endsWith('/api/lan/status') && res.request().method() === 'GET'
      );
      releaseStale();
      await guard.race(staleResponse);
      await expect(dialog.getByText('Mobile browser access is off', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();

      guard.assertNoErrors();
    } finally {
      releaseStale();
      guard?.dispose();
      await context.close();
    }
  });

  test('failed overlapping silent /api/lan/status refresh still hydrates from initial response', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    let releaseInitial!: () => void;
    const initialGate = new Promise<void>((resolve) => {
      releaseInitial = resolve;
    });
    let firstSeenResolve!: () => void;
    const firstSeen = new Promise<void>((resolve) => {
      firstSeenResolve = resolve;
    });
    let statusCalls = 0;

    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page, {
        allowedConsoleErrors: [/status of 500/i],
        allowedServerErrorUrls: [/\/api\/lan\/status$/],
      });
      await page.route('**/api/lan/status', async (route) => {
        statusCalls += 1;
        if (statusCalls === 1) {
          firstSeenResolve();
          await initialGate;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              enabled: false,
              lanAvailable: true,
              port: null,
              isLoopback: true,
              paired: true,
              addresses: [],
              sessionCount: 0,
            }),
          });
          return;
        }
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Temporary failure' }),
        });
      });

      await guard.race(page.goto(`${rt.server.url}/lan`));
      await guard.race(firstSeen);

      const dialog = page.locator('dialog[open]');
      await expect(dialog).toBeVisible();
      const failedRefresh = watchResponse(
        page,
        (res) => res.url().endsWith('/api/lan/status') && res.request().method() === 'GET' && res.status() === 500
      );
      await page.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await guard.race(failedRefresh);
      await expect(dialog.getByText('Checking status...', { exact: true })).toBeVisible();

      const initialResponse = watchResponse(
        page,
        (res) => res.url().endsWith('/api/lan/status') && res.request().method() === 'GET' && res.status() === 200
      );
      releaseInitial();
      await guard.race(initialResponse);

      await expect(dialog.getByText('Mobile browser access is off', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Turn on', exact: true })).toBeEnabled();
      await expect(dialog.getByRole('alert')).toHaveCount(0);

      guard.assertNoErrors();
    } finally {
      releaseInitial();
      guard?.dispose();
      await context.close();
    }
  });

  test('LAN pairing gate handles formatted paste, short-code validation, focus restoration, #pair= hashchange, and non-replay on remount', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;
    let claimMode: 'pairing' | 'unavailable' = 'pairing';
    const postedCodes: string[] = [];

    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page, {
        allowedConsoleErrors: [/status of 401/i, /status of 503/i],
        allowedServerErrorUrls: [/\/api\/lan\/pair$/, /\/api\/instance\/claim$/],
      });

      await page.route('**/api/instance/claim', async (route) => {
        if (claimMode === 'unavailable') {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Temporarily unavailable' }),
          });
          return;
        }
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Pairing required' }),
        });
      });

      await page.route('**/api/lan/pair', async (route) => {
        const body = route.request().postDataJSON() as { code?: string };
        postedCodes.push(String(body.code ?? ''));
        if (body.code === '87654321') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ paired: true, expiresAt: Date.now() + 60_000 }),
          });
          return;
        }
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Invalid or expired pairing code.' }),
        });
      });

      await guard.race(page.goto(`${rt.server.url}/#pair=11111111&stay=1`));
      const dialog = page.locator('dialog[open]');
      await expect(dialog.getByRole('heading', { name: 'Pair this device' })).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#stay=1');
      await expect(dialog.getByRole('alert')).toHaveText('Invalid or expired pairing code.');
      expect(postedCodes).toEqual(['11111111']);

      const codeInput = dialog.getByLabel('Pairing code');
      await expect(codeInput).toBeFocused();
      await expect(codeInput).not.toHaveAttribute('maxlength');

      await codeInput.fill('1234');
      await dialog.getByRole('button', { name: 'Pair device', exact: true }).click();
      await expect(dialog.getByRole('alert')).toHaveText('Enter the 8-digit pairing code shown on desktop.');
      await expect(codeInput).toBeFocused();
      expect(postedCodes).toEqual(['11111111']);

      await codeInput.fill('');
      await dialog.getByRole('button', { name: 'Pair device', exact: true }).click();
      await expect(dialog.getByRole('alert')).toHaveText('Enter the 8-digit pairing code shown on desktop.');
      expect(postedCodes).toEqual(['11111111']);

      await codeInput.focus();
      await page.keyboard.insertText('1234 5678');
      await expect(codeInput).toHaveValue('12345678');
      await codeInput.fill('');
      await codeInput.focus();
      await page.keyboard.insertText(' 1234-5678 ');
      await expect(codeInput).toHaveValue('12345678');

      const hashChangeState = await page.evaluate(() => {
        const nextHref = `${window.location.pathname}${window.location.search}#pair=22222222&stay=2`;
        window.history.replaceState({ tab: 'pairing' }, '', nextHref);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        return {
          hash: window.location.hash,
          state: window.history.state as { tab?: string } | null,
        };
      });
      expect(hashChangeState.hash).toBe('#stay=2');
      expect(hashChangeState.state).toEqual({ tab: 'pairing' });
      await expect.poll(() => postedCodes.length).toBe(2);
      expect(postedCodes).toEqual(['11111111', '22222222']);
      await expect(dialog.getByRole('alert')).toHaveText('Invalid or expired pairing code.');
      await expect(codeInput).toBeFocused();

      claimMode = 'unavailable';
      await codeInput.fill('87654321');
      await dialog.getByRole('button', { name: 'Pair device', exact: true }).click();
      await expect(dialog.getByRole('heading', { name: 'Cannot reach Tsubasa~ Cloud' })).toBeVisible();
      expect(postedCodes).toEqual(['11111111', '22222222', '87654321']);

      claimMode = 'pairing';
      await dialog.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(dialog.getByRole('heading', { name: 'Pair this device' })).toBeVisible();
      await expect(dialog.getByLabel('Pairing code')).toHaveValue('');
      await expect(dialog.getByRole('alert')).toHaveCount(0);
      expect(postedCodes).toEqual(['11111111', '22222222', '87654321']);

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('LAN access modal clears expired pairing code and restores network addresses', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let guard: PageErrorGuard | undefined;

    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);

      await page.route('**/api/lan/status', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            enabled: true,
            lanAvailable: true,
            port: 49999,
            isLoopback: true,
            paired: true,
            addresses: ['http://192.0.2.10:49999'],
            sessionCount: 0,
          }),
        });
      });

      await page.route('**/api/lan/pairing-code', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            code: '98765432',
            expiresAt: Date.now() + 1_200,
            links: ['http://192.0.2.10:49999/#pair=98765432'],
          }),
        });
      });

      await guard.race(page.goto(`${rt.server.url}/lan`));
      const dialog = page.locator('dialog[open]');
      await expect(dialog.getByText('Network addresses', { exact: true })).toBeVisible();
      await expect(
        dialog.getByRole('button', { name: 'Copy network address http://192.0.2.10:49999' })
      ).toBeVisible();

      await dialog.getByRole('button', { name: 'Generate code', exact: true }).click();
      await expect(dialog.getByRole('button', { name: 'Copy pairing code 98765432' })).toBeVisible();
      await expect(dialog.getByText('Network addresses', { exact: true })).toHaveCount(0);

      await expect(dialog.getByText('Network addresses', { exact: true })).toBeVisible({ timeout: 5_000 });
      await expect(dialog.getByRole('button', { name: 'Copy pairing code 98765432' })).toHaveCount(0);
      await expect(dialog.getByRole('button', { name: 'Generate code', exact: true })).toBeVisible();

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });

  test('dark-mode restoring workspace dialog inherits darkColors surface and readable primary text', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    seedAuthorizedAccount('acc-lan-restore', 'lan-restore@example.com', 'LAN Restore');

    const context = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
    let desktopProof: string | null = null;
    let guard: PageErrorGuard | undefined;
    try {
      const proof = await createDesktopSessionProof(rt.server.url);
      desktopProof = proof;
      await context.route('**/api/instance/*', async (route) => {
        await route.continue({
          headers: {
            ...route.request().headers(),
            'x-tsubasa-electron-proof': proof,
          },
        });
      });
      await context.addInitScript(() => {
        const listeners: Array<(visible: boolean) => void> = [];
        let visible = true;
        const bridge: TsubasaDesktopBridge = {
          isElectron: true,
          setTitle() {},
          getThemeChoice(): DesktopThemeChoice {
            return 'dark';
          },
          getUiVisible(): boolean {
            return visible;
          },
          onUiVisibilityChanged(callback: (nextVisible: boolean) => void) {
            listeners.push(callback);
            return () => {
              const idx = listeners.indexOf(callback);
              if (idx >= 0) listeners.splice(idx, 1);
            };
          },
          setThemeChoice() {},
          async isElevated(): Promise<boolean> {
            return false;
          },
          onAuthCompleted() {
            return () => {};
          },
          async startDownload(): Promise<boolean> {
            return true;
          },
          async pauseDownload(): Promise<boolean> {
            return true;
          },
          async resumeDownload(): Promise<boolean> {
            return true;
          },
          async cancelDownload(): Promise<boolean> {
            return true;
          },
          async revealDownload(): Promise<boolean> {
            return true;
          },
          async dismissDownload(): Promise<boolean> {
            return true;
          },
          onDownloadUpdated() {
            return () => {};
          },
        };
        window.tsubasaDesktop = bridge;
        (window as Window & { __setMockUiVisible?: (nextVisible: boolean) => void }).__setMockUiVisible = (
          nextVisible: boolean
        ) => {
          visible = nextVisible;
          for (const listener of [...listeners]) {
            listener(nextVisible);
          }
        };
      });

      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

      await page.evaluate(() => {
        (window as Window & { __setMockUiVisible?: (nextVisible: boolean) => void }).__setMockUiVisible?.(false);
      });

      const restoringDialog = page.locator('dialog[open][aria-label="Restoring workspace access"]');
      await expect(restoringDialog).toBeVisible();
      await expect(page.locator('#root > [inert]')).toHaveCount(1);

      const restoringMetrics = await restoringDialog.evaluate((dialogEl) => {
        const wrapper = dialogEl.parentElement;
        const surface = dialogEl.firstElementChild;
        const textEl = dialogEl.querySelector('p');
        if (!(wrapper instanceof HTMLElement) || !(surface instanceof HTMLElement) || !(textEl instanceof HTMLElement)) {
          throw new Error('Missing restoring dialog elements');
        }
        const surfaceStyle = getComputedStyle(surface);
        const textStyle = getComputedStyle(textEl);
        return {
          wrapperTheme: wrapper.getAttribute('data-theme'),
          insideInert: wrapper.closest('[inert]') !== null,
          surfaceBg: surfaceStyle.backgroundColor,
          textColor: textStyle.color,
          fontSize: textStyle.fontSize,
          fontFamily: textStyle.fontFamily,
          textContent: textEl.textContent,
        };
      });
      expect(restoringMetrics.wrapperTheme).toBe('dark');
      expect(restoringMetrics.insideInert).toBe(false);
      expect(restoringMetrics.surfaceBg).toBe('rgb(18, 33, 29)');
      expect(restoringMetrics.textColor).toBe('rgb(229, 242, 235)');
      expect(restoringMetrics.fontSize).toBe('13px');
      expect(restoringMetrics.fontFamily).toContain('Montserrat');
      expect(restoringMetrics.textContent).toBe('Restoring workspace access…');

      await page.evaluate(() => {
        (window as Window & { __setMockUiVisible?: (nextVisible: boolean) => void }).__setMockUiVisible?.(true);
      });
      await expect(restoringDialog).toHaveCount(0);
      await expect(page.locator('#root > [inert]')).toHaveCount(0);

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      try {
        await context.close();
      } finally {
        if (desktopProof) {
          await deleteDesktopSessionProof(rt.server.url, desktopProof);
        }
      }
    }
  });

  test('mobile touch short-tap on file does not download or select, explicit Download button downloads, and touch drag to ActionPortal drop strip trashes file against live server', async ({
    browser,
  }) => {
    const rt = requireRuntime();
    const acc = seedAuthorizedAccount('acc-touch-live', 'touch-live@example.com', 'Touch Live');
    const payload = Buffer.from('live touch gesture payload');
    seedSyncedFile({
      id: 'file-touch-live-1',
      account: acc,
      driveFileId: 'drv-touch-live-1',
      virtualPath: '/touch-check.txt',
      content: payload,
      mimeType: 'text/plain',
    });

    const context = await browser.newContext({
      viewport: MOBILE_VIEWPORT,
      hasTouch: true,
      isMobile: true,
      acceptDownloads: true,
    });
    let guard: PageErrorGuard | undefined;
    try {
      const page = await context.newPage();
      guard = attachPageErrorGuards(page);
      await guard.race(page.goto(rt.server.url));
      await waitForWorkspaceIdle(page, { errorGuard: guard });

      const row = page
        .locator('[data-file-table-viewport="true"] [role="row"]', { hasText: 'touch-check.txt' })
        .locator('[data-row="true"]');
      await expect(row).toBeVisible();

      let shortTapDownloadEvents = 0;
      let shortTapDownloadRequests = 0;
      const onDownload = () => {
        shortTapDownloadEvents += 1;
      };
      const onRequest = (req: { url: () => string }) => {
        if (req.url().includes('/api/items/download')) {
          shortTapDownloadRequests += 1;
        }
      };
      page.on('download', onDownload);
      page.on('request', onRequest);
      try {
        const shortTapFeedback = await row.evaluate(
          (el) =>
            new Promise<{ pressedOnDown: string | null; releasedAfterTap: boolean }>((resolve, reject) => {
              const timeout = window.setTimeout(() => {
                observer.disconnect();
                reject(new Error('Timed out waiting for file row press release'));
              }, 2000);
              const observer = new MutationObserver(() => {
                if (el.getAttribute('data-pressed') === null) {
                  window.clearTimeout(timeout);
                  observer.disconnect();
                  resolve({ pressedOnDown, releasedAfterTap: true });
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
                  pointerId: 1,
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
                  pointerId: 1,
                  pointerType: 'touch',
                  clientX: x,
                  clientY: y,
                })
              );
            })
        );
        expect(shortTapFeedback.pressedOnDown).toBe('true');
        expect(shortTapFeedback.releasedAfterTap).toBe(true);
        await page.waitForTimeout(300);
        expect(shortTapDownloadEvents).toBe(0);
        expect(shortTapDownloadRequests).toBe(0);
        await expect(row.locator('..')).toHaveAttribute('aria-selected', 'false');
      } finally {
        page.off('download', onDownload);
        page.off('request', onRequest);
      }

      const download = await captureNativeDownload(page, guard, async () => {
        await row.getByRole('button', { name: 'Download file' }).click();
      });
      expect(await readDownloadBuffer(download)).toEqual(payload);

      const viewportTopBeforeDrag = await page
        .locator('[data-file-table-viewport="true"]')
        .evaluate((el) => el.getBoundingClientRect().top);
      const startBox = await row.boundingBox();
      expect(startBox).not.toBeNull();
      const startX = startBox!.x + startBox!.width / 2;
      const startY = startBox!.y + startBox!.height / 2;
      await row.evaluate(
        (el, { x, y }) => {
          el.dispatchEvent(
            new PointerEvent('pointerdown', {
              bubbles: true,
              cancelable: true,
              isPrimary: true,
              button: 0,
              pointerId: 2,
              pointerType: 'touch',
              clientX: x,
              clientY: y,
            })
          );
        },
        { x: startX, y: startY }
      );
      await page.waitForTimeout(450);
      await page.evaluate(
        ({ x, y }) => {
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              cancelable: true,
              isPrimary: true,
              button: 0,
              pointerId: 2,
              pointerType: 'touch',
              clientX: x + 12,
              clientY: y,
            })
          );
        },
        { x: startX, y: startY }
      );

      const trashTarget = page.locator('[data-touch-drop-strip="true"] [data-drop-trash="true"]');
      await expect(trashTarget).toBeVisible();
      const stripMetrics = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('[data-action-portal-bar="true"]');
        const strip = document.querySelector<HTMLElement>('[data-touch-drop-strip="true"]');
        const viewport = document.querySelector<HTMLElement>('[data-file-table-viewport="true"]');
        if (!bar || !strip || !viewport) throw new Error('Missing touch drop strip or table viewport');
        const chips = Array.from(
          strip.querySelectorAll<HTMLElement>('[data-drop-path], [data-drop-trash="true"]')
        ).map((el) => el.getBoundingClientRect());
        const chipsLeft = Math.min(...chips.map((r) => r.left));
        const chipsRight = Math.max(...chips.map((r) => r.right));
        const stripRect = strip.getBoundingClientRect();
        return {
          barBottom: bar.getBoundingClientRect().bottom,
          stripLeft: stripRect.left,
          stripRight: stripRect.right,
          stripTop: stripRect.top,
          chipsCenter: (chipsLeft + chipsRight) / 2,
          viewportTop: viewport.getBoundingClientRect().top,
        };
      });
      expect(stripMetrics.stripLeft).toBeLessThanOrEqual(1);
      expect(stripMetrics.stripRight).toBeGreaterThanOrEqual(MOBILE_VIEWPORT.width - 1);
      expect(Math.abs(stripMetrics.stripTop - stripMetrics.barBottom)).toBeLessThanOrEqual(1);
      expect(Math.abs(stripMetrics.chipsCenter - MOBILE_VIEWPORT.width / 2)).toBeLessThanOrEqual(2);
      expect(Math.abs(stripMetrics.viewportTop - viewportTopBeforeDrag)).toBeLessThanOrEqual(1);
      const trashBox = await trashTarget.boundingBox();
      expect(trashBox).not.toBeNull();
      const trashX = trashBox!.x + trashBox!.width / 2;
      const trashY = trashBox!.y + trashBox!.height / 2;

      const trashResponse = watchResponse(
        page,
        (res) => res.url().includes('/api/files/file-touch-live-1/trash') && res.request().method() === 'POST'
      );
      await page.evaluate(
        ({ x, y }) => {
          window.dispatchEvent(
            new PointerEvent('pointermove', {
              bubbles: true,
              cancelable: true,
              isPrimary: true,
              button: 0,
              pointerId: 2,
              pointerType: 'touch',
              clientX: x,
              clientY: y,
            })
          );
          window.dispatchEvent(
            new PointerEvent('pointerup', {
              bubbles: true,
              cancelable: true,
              isPrimary: true,
              button: 0,
              pointerId: 2,
              pointerType: 'touch',
              clientX: x,
              clientY: y,
            })
          );
        },
        { x: trashX, y: trashY }
      );
      expect((await guard.race(trashResponse)).status()).toBe(200);
      await waitForWorkspaceIdle(page, { errorGuard: guard });
      await expect(row).toHaveCount(0);

      guard.assertNoErrors();
    } finally {
      guard?.dispose();
      await context.close();
    }
  });
});
