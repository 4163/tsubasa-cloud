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
const UPSTREAM_SNAP_JSON_HTML = path.resolve(REPO_ROOT_DIR, '..', 'snap', 'snap - multi-page_json', 'html');
const FIXED_TIMESTAMP_SEC = 1_735_689_600;
const CUSTOM_TITLE = 'Media Archive & "Photobooks"';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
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
    const relative = reqPath === '/' ? 'page-1.html' : reqPath.replace(/^\/+/, '');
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

function spliceMultiPageJsonSnippet(templateHtml: string, snippetHtml: string): string {
  const versionMatch = /<meta name="jsonVersion" content="[^"]+">/.exec(snippetHtml);
  const headerMatch = /<div class="header">[\s\S]*?<\/div>\s*<\/div>/.exec(snippetHtml);
  const filesMatch = /<ul id="files" class="view-tiles" data-path="root">[\s\S]*?<\/ul>/.exec(snippetHtml);
  if (!versionMatch || !headerMatch || !filesMatch) {
    throw new Error('Failed to extract snippet blocks from multi-page_json/snap.html');
  }
  return templateHtml
    .replace(/<meta name="jsonPath" content="[^"]+">/, '<meta name="jsonPath" content="directories.json">')
    .replace(/<meta name="jsonVersion" content="[^"]+">/, versionMatch[0])
    .replace(/<div class="header">[\s\S]*?<\/div>\s*<\/div>/, headerMatch[0])
    .replace(/<ul id="files" class="view-tiles" data-path="root">[\s\S]*?<\/ul>/, filesMatch[0]);
}

test.describe('snap-export exported HTML viewer', () => {
  test('renders standalone single-file_dom offline and integrates multi-page_json with upstream snap', async ({ page }) => {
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
      insertFolder.run('fld-scans', '/Pictures/Scans', 'Scans', 'fld-pictures', nowSec, nowSec);

      const insertFile = env.sqlite.prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed, created_at, updated_at)
         VALUES (?, 2, ?, ?, ?, ?, ?, 'viewer.owner@example.com', ?, ?, 0, ?, ?)`,
      );
      insertFile.run('file-root', '/root-note.txt', 'root-note.txt', 128, 'text/plain', 'h1', 'd1', null, nowSec, nowSec);
      insertFile.run('file-photobooks', '/Pictures/Photobooks/cover.jpg', 'cover.jpg', 2048, 'image/jpeg', 'h2', 'd2', 'fld-photobooks', nowSec, nowSec);
      insertFile.run('file-scans', '/Pictures/Scans/booklet.png', 'booklet.png', 512, 'image/png', 'h3', 'd3', 'fld-scans', nowSec, nowSec);

      const server = await env.startServer();
      const zipPath = path.join(extractDir, 'export.zip');
      const cliRes = await runCli(
        ['--server', server.url, 'ext', 'snap-export', 'archive:/', '--title', CUSTOM_TITLE, '-o', zipPath, '--json'],
        { homeDir: env.homeDir, cwd: extractDir, env: { PYTHONDONTWRITEBYTECODE: '1' } },
      );
      expect(cliRes.exitCode, cliRes.stderr).toBe(0);
      await extractZipToDir(zipPath, extractDir);

      const singleUrl = pathToFileURL(path.join(extractDir, 'single-file_dom', 'snap.html')).href;
      const singleGuard = attachStrictErrorGuards(page);
      await page.goto(singleUrl);
      await expect(page.locator('.header h1')).toHaveText(CUSTOM_TITLE);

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

      await expect(page.getByText('Show date modified')).toBeVisible();
      await page.locator('.sliders label', { has: page.locator('.date-toggle') }).click();
      await expect(page.locator('.date-toggle')).toBeChecked();
      await expect(page.locator('html')).toHaveClass(/show-date/);
      await page.locator('.sliders label', { has: page.locator('.size-toggle') }).click();
      await expect(page.locator('.size-toggle')).toBeChecked();
      await expect(page.locator('html')).toHaveClass(/show-size/);

      const rootNoteRow = page.locator('#files a', { hasText: 'root-note.txt' });
      await rootNoteRow.locator('.copy').click();
      await expect(page.locator('#files .copy-feedback')).toHaveText('Copied');
      singleGuard.assertClean();

      if (fs.existsSync(path.join(UPSTREAM_SNAP_JSON_HTML, 'page-1.html'))) {
        const hostedDir = path.join(extractDir, 'upstream-hosted');
        fs.cpSync(UPSTREAM_SNAP_JSON_HTML, hostedDir, { recursive: true });
        fs.copyFileSync(
          path.join(extractDir, 'multi-page_json', 'directories.json'),
          path.join(hostedDir, 'directories.json'),
        );
        const spliced = spliceMultiPageJsonSnippet(
          fs.readFileSync(path.join(hostedDir, 'page-1.html'), 'utf8'),
          fs.readFileSync(path.join(extractDir, 'multi-page_json', 'snap.html'), 'utf8'),
        );
        fs.writeFileSync(path.join(hostedDir, 'page-1.html'), spliced, 'utf8');

        staticServer = await startStaticServer(hostedDir);
        const jsonPage = await page.context().newPage();
        const jsonGuard = attachStrictErrorGuards(jsonPage);
        await jsonPage.goto(staticServer.url);
        await expect(jsonPage.locator('.header h1')).toHaveText(CUSTOM_TITLE);
        await jsonPage.locator('#files a', { hasText: 'Pictures' }).click();
        await jsonPage.locator('#files a', { hasText: 'Photobooks' }).click();
        await expect(jsonPage.locator('#files a', { hasText: 'cover.jpg' })).toBeVisible();
        expect(new URL(jsonPage.url()).hash).toBe(photobooksHash);
        await jsonPage.reload();
        await expect(jsonPage.locator('#files a', { hasText: 'cover.jpg' })).toBeVisible();
        await jsonPage.locator('#search').fill('>*file booklet');
        await expect(jsonPage.locator('#files a', { hasText: 'booklet.png' })).toBeVisible();
        jsonGuard.assertClean();
        await jsonPage.close();
      }
    } finally {
      if (staticServer) {
        await staticServer.close();
      }
      await env.cleanup();
      await removeTempDir(extractDir);
    }
  });
});
