import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import yauzl from 'yauzl';
import { probePythonInterpreter } from '../../src/cli/lib/extensions.js';
import { REPO_ROOT_DIR, runCli } from '../helpers/cliTestRunner.js';
import { createServerTestEnv, createTempHomeDir, removeTempDir } from '../helpers/serverTestEnv.js';

const SNAP_EXTENSION_SRC = path.join(REPO_ROOT_DIR, 'extensions', 'snap-export');
const FIXED_TIMESTAMP_SEC = 1_735_689_600;
const IMG_XSS_FOLDER = '<img src=x onerror=window.__xss=1>';
const SCRIPT_XSS_FILE = 'bad"<script>window.__xss=2&.txt';
const JS_SCHEME_FOLDER = ' javascript:window.__xss=3';
const XSS_TITLE = 'Snap </script><script>window.__xss=2</script> & "Check"';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
};

function attachStrictErrorGuards(page: Page): { assertClean: () => void } {
  const errors: string[] = [];
  page.on('pageerror', (err) => {
    errors.push(`pageerror: ${err.message}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
  return {
    assertClean() {
      expect(errors).toEqual([]);
    },
  };
}

async function extractZipToDir(zipPath: string, targetDir: string): Promise<void> {
  const buf = fs.readFileSync(zipPath);
  const zipfile = await yauzl.fromBufferPromise(buf, {
    validateEntrySizes: true,
    strictFileNames: true,
  });
  try {
    for await (const entry of zipfile.eachEntry()) {
      const destPath = path.join(targetDir, entry.fileName);
      if (entry.fileName.endsWith('/')) {
        fs.mkdirSync(destPath, { recursive: true });
        continue;
      }
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const stream = await zipfile.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      fs.writeFileSync(destPath, Buffer.concat(chunks));
    }
  } finally {
    zipfile.close();
  }
}

async function startStaticServer(rootDir: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const relative = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const filePath = path.resolve(rootDir, relative);
    if (!filePath.startsWith(path.resolve(rootDir) + path.sep) && filePath !== path.resolve(rootDir)) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end();
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind static server');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test.describe('snap-export exported HTML viewer', () => {
  test('renders offline single-file_dom, hosted multi-page_json, and file:// JSON guidance safely', async ({ page }) => {
    test.skip(probePythonInterpreter(process.env) === null, 'No Python 3 interpreter installed on this host');

    const env = await createServerTestEnv();
    const extractDir = createTempHomeDir('tsubasa-snap-e2e-');
    let staticServer: { url: string; close: () => Promise<void> } | null = null;

    try {
      fs.cpSync(SNAP_EXTENSION_SRC, path.join(env.homeDir, 'extensions', 'snap-export'), { recursive: true });
      const nowSec = FIXED_TIMESTAMP_SEC;
      env.sqlite
        .prepare(
          `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool, created_at, updated_at)
           VALUES (2, 'Media Archive', 'archive', 2, '_Tsubasa_Pool_2', 0, ?, ?)`,
        )
        .run(nowSec, nowSec);
      env.sqlite
        .prepare(
          `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, sync_state, is_disabled, created_at, updated_at)
           VALUES ('viewer.owner@example.com', 'viewer.owner@example.com', 'Viewer', 2, 16106127360, 0, 'idle', 0, ?, ?)`,
        )
        .run(nowSec, nowSec);

      const insertFolder = env.sqlite.prepare(
        `INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id, created_at, updated_at)
         VALUES (?, 2, ?, ?, ?, ?, ?)`,
      );
      insertFolder.run('fld-pictures', '/Pictures', 'Pictures', null, nowSec, nowSec);
      insertFolder.run('fld-photobooks', '/Pictures/Photobooks', 'Photobooks', 'fld-pictures', nowSec, nowSec);
      insertFolder.run('fld-img', `/${IMG_XSS_FOLDER}`, IMG_XSS_FOLDER, null, nowSec, nowSec);
      insertFolder.run('fld-js', `/${JS_SCHEME_FOLDER}`, JS_SCHEME_FOLDER, null, nowSec, nowSec);

      const insertFile = env.sqlite.prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed, created_at, updated_at)
         VALUES (?, 2, ?, ?, ?, ?, ?, 'viewer.owner@example.com', ?, ?, 0, ?, ?)`,
      );
      insertFile.run('file-root', '/root-note.txt', 'root-note.txt', 128, 'text/plain', 'h1', 'd1', null, nowSec, nowSec);
      insertFile.run('file-photobooks', '/Pictures/Photobooks/cover.jpg', 'cover.jpg', 2048, 'image/jpeg', 'h2', 'd2', 'fld-photobooks', nowSec, nowSec);
      insertFile.run('file-script', `/${IMG_XSS_FOLDER}/${SCRIPT_XSS_FILE}`, SCRIPT_XSS_FILE, 64, 'text/plain', 'h3', 'd3', 'fld-img', nowSec, nowSec);
      insertFile.run('file-js', `/${JS_SCHEME_FOLDER}/safe.txt`, 'safe.txt', 32, 'text/plain', 'h4', 'd4', 'fld-js', nowSec, nowSec);

      const server = await env.startServer();
      const zipPath = path.join(extractDir, 'export.zip');
      const cliRes = await runCli(
        ['--server', server.url, 'ext', 'snap-export', 'archive:/', '--title', XSS_TITLE, '-o', zipPath, '--json'],
        { homeDir: env.homeDir, cwd: extractDir, env: { PYTHONDONTWRITEBYTECODE: '1' } },
      );
      expect(cliRes.exitCode, cliRes.stderr).toBe(0);
      await extractZipToDir(zipPath, extractDir);

      const singleUrl = pathToFileURL(path.join(extractDir, 'single-file_dom', 'snap.html')).href;
      const singleGuard = attachStrictErrorGuards(page);
      await page.goto(singleUrl);
      await expect(page.locator('.header h1')).toHaveText(XSS_TITLE);
      expect(await page.evaluate(() => (window as { __xss?: unknown }).__xss)).toBeUndefined();

      const jsFolderLink = page.locator('#files a', { hasText: JS_SCHEME_FOLDER });
      const jsHref = await jsFolderLink.getAttribute('href');
      expect(jsHref).toMatch(/^#a\d+$/);
      await jsFolderLink.click();
      await expect(page.locator('#files a', { hasText: 'safe.txt' })).toBeVisible();
      expect(await page.evaluate(() => (window as { __xss?: unknown }).__xss)).toBeUndefined();

      await page.locator('#files a', { hasText: '..' }).click();
      await page.locator('#files a', { hasText: IMG_XSS_FOLDER }).click();
      await expect(page.locator('#files a', { hasText: SCRIPT_XSS_FILE })).toBeVisible();
      expect(await page.evaluate(() => (window as { __xss?: unknown }).__xss)).toBeUndefined();

      await page.locator('.directory-path a', { hasText: '~' }).click();
      await page.locator('#files a', { hasText: 'Pictures' }).click();
      await page.locator('#files a', { hasText: 'Photobooks' }).click();
      await expect(page.locator('#files a', { hasText: 'cover.jpg' })).toBeVisible();
      const photobooksHash = new URL(page.url()).hash;
      expect(photobooksHash).toMatch(/^#a\d+b\d+$/);

      await page.reload();
      await expect(page.locator('#files a', { hasText: 'cover.jpg' })).toBeVisible();
      await expect(page.locator('.directory-path a', { hasText: 'Pictures' })).toBeVisible();
      await page.locator('.directory-path a', { hasText: 'Pictures' }).click();
      await expect(page.locator('#files a', { hasText: 'Photobooks' })).toBeVisible();

      const search = page.locator('#search');
      await search.fill('>* cover');
      await expect(page.locator('#files li.directory-header')).toContainText('Pictures / Photobooks');
      await expect(page.locator('#files a', { hasText: 'cover.jpg' })).toBeVisible();
      await search.fill('>*file root-note');
      await expect(page.locator('#files a', { hasText: 'root-note.txt' })).toBeVisible();
      await page.locator('#files a', { hasText: 'root-note.txt' }).click();
      await expect(page.locator('#files a', { hasText: 'root-note.txt' })).toHaveClass(/highlight/);

      await expect(page.getByText('Show catalog update time')).toBeVisible();
      await page.locator('.sliders label', { has: page.locator('.date-toggle') }).click();
      await expect(page.locator('.date-toggle')).toBeChecked();
      await expect(page.locator('html')).toHaveClass(/show-date/);
      await page.locator('.sliders label', { has: page.locator('.size-toggle') }).click();
      await expect(page.locator('.size-toggle')).toBeChecked();
      await expect(page.locator('html')).toHaveClass(/show-size/);

      const rootNoteRow = page.locator('#files a', { hasText: 'root-note.txt' });
      await rootNoteRow.locator('.copy').click();
      await expect(page.locator('#snap-status')).toHaveText('Copied');
      await expect(page.locator('#snap-status')).not.toHaveText('Copy failed');
      singleGuard.assertClean();

      staticServer = await startStaticServer(path.join(extractDir, 'multi-page_json'));
      const jsonPage = await page.context().newPage();
      const jsonGuard = attachStrictErrorGuards(jsonPage);
      await jsonPage.goto(staticServer.url);
      await expect(jsonPage.locator('#files a', { hasText: 'Pictures' })).toBeVisible();
      await jsonPage.locator('#files a', { hasText: 'Pictures' }).click();
      await jsonPage.locator('#files a', { hasText: 'Photobooks' }).click();
      await expect(jsonPage.locator('#files a', { hasText: 'cover.jpg' })).toBeVisible();
      const hostedHash = new URL(jsonPage.url()).hash;
      expect(hostedHash).toBe(photobooksHash);
      await jsonPage.reload();
      await expect(jsonPage.locator('#files a', { hasText: 'cover.jpg' })).toBeVisible();
      await jsonPage.locator('#search').fill('>*file safe');
      await expect(jsonPage.locator('#files a', { hasText: 'safe.txt' })).toBeVisible();
      expect(await jsonPage.evaluate(() => (window as { __xss?: unknown }).__xss)).toBeUndefined();
      jsonGuard.assertClean();
      await jsonPage.close();

      const offlineJsonPage = await page.context().newPage();
      const offlineJsonUrl = pathToFileURL(path.join(extractDir, 'multi-page_json', 'index.html')).href;
      await offlineJsonPage.goto(offlineJsonUrl);
      await expect(offlineJsonPage.locator('#snap-status')).toHaveText(
        'Cannot load directory data. JSON pages need HTTP serving.',
      );
      await offlineJsonPage.close();
    } finally {
      if (staticServer) {
        await staticServer.close();
      }
      await env.cleanup();
      await removeTempDir(extractDir);
    }
  });
});
