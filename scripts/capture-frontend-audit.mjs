import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');

export const VIEWPORTS = {
  'desktop-16x9': { width: 1366, height: 768 },
  mobile: { width: 390, height: 844 },
};

export const THEMES = ['light', 'dark'];

export const DEFAULT_SURFACES = [
  { name: 'Workspace', state: 'main' },
  { name: 'Trash', state: 'view' },
  { name: 'NewFolder', state: 'modal' },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
};

export function buildCaptureFilename({ state, breakpoint, theme }) {
  if (!Object.prototype.hasOwnProperty.call(VIEWPORTS, breakpoint)) {
    throw new Error(`Unsupported breakpoint: ${breakpoint}`);
  }
  if (theme !== 'light' && theme !== 'dark') {
    throw new Error(`Unsupported theme: ${theme}`);
  }
  const suffix = theme === 'dark' ? '--dark' : '';
  return `${state}--${breakpoint}${suffix}.png`;
}

export function buildCapturePath({ outDir, surface, state, breakpoint, theme }) {
  return path.join(outDir, surface, buildCaptureFilename({ state, breakpoint, theme }));
}

export function parseCaptureCliArgs(argv, repoRoot = REPO_ROOT) {
  let url = null;
  let outDir = path.resolve(repoRoot, '.agents/frontend-audit');
  let distDir = path.resolve(repoRoot, 'dist/demo');
  let selectedSurfaces = DEFAULT_SURFACES;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url' && i + 1 < argv.length) {
      url = argv[++i];
      continue;
    }
    if (arg === '--out' && i + 1 < argv.length) {
      outDir = path.resolve(repoRoot, argv[++i]);
      continue;
    }
    if (arg === '--dist' && i + 1 < argv.length) {
      distDir = path.resolve(repoRoot, argv[++i]);
      continue;
    }
    if (arg === '--surfaces' && i + 1 < argv.length) {
      const requested = argv[++i]
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
      const matched = DEFAULT_SURFACES.filter(
        (surface) =>
          requested.includes(surface.name.toLowerCase()) ||
          requested.includes(`${surface.name}/${surface.state}`.toLowerCase())
      );
      if (matched.length === 0) {
        const valid = DEFAULT_SURFACES.map((s) => `${s.name}/${s.state}`).join(', ');
        throw new Error(`No matching surfaces in --surfaces. Available: ${valid}`);
      }
      selectedSurfaces = matched;
    }
  }

  return {
    url,
    outDir,
    distDir,
    surfaces: selectedSurfaces,
  };
}

function startStaticServer(rootDir) {
  if (!fs.existsSync(path.join(rootDir, 'index.html'))) {
    throw new Error(`Built demo bundle not found at ${rootDir}. Run "npm run build:demo" first.`);
  }

  const resolvedRoot = path.resolve(rootDir);
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    let rawPath;
    try {
      rawPath = decodeURIComponent(reqUrl.pathname);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    const relativePath = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
    let filePath = path.resolve(resolvedRoot, relativePath);

    if (filePath !== resolvedRoot && !filePath.startsWith(resolvedRoot + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(resolvedRoot, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to bind static server port.'));
        return;
      }
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}`,
      });
    });
  });
}

async function waitForWorkspaceIdle(page) {
  await page.locator('[aria-label="Loading workspace"]').waitFor({ state: 'hidden', timeout: 15_000 });
  await page.getByRole('banner').waitFor({ state: 'visible', timeout: 15_000 });
  await page.waitForFunction(
    () => Boolean(window.__tsubasaDebug && window.__tsubasaDebug.getState().isIdle),
    null,
    { timeout: 15_000 }
  );
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) {
      await document.fonts.ready;
    }
  });
}

async function applyTheme(page, theme) {
  const label = theme === 'dark' ? 'Dark mode' : 'Light mode';
  await page.getByRole('button', { name: label }).click();
  await page.waitForFunction(
    (expected) => document.documentElement.getAttribute('data-theme') === expected,
    theme,
    { timeout: 10_000 }
  );
}

async function navigateSidebar(page, breakpoint, navLabel) {
  if (breakpoint === 'mobile') {
    const toggleBtn = page.getByRole('button', { name: 'Toggle navigation drawer' });
    await toggleBtn.click();
    const drawerNav = page.locator('dialog[open] nav[aria-label="Main Navigation"]');
    await drawerNav.waitFor({ state: 'visible', timeout: 10_000 });
    await drawerNav.getByRole('button', { name: navLabel }).click();
    if (await drawerNav.isVisible()) {
      await page.keyboard.press('Escape');
    }
    await drawerNav.waitFor({ state: 'hidden', timeout: 10_000 });
  } else {
    const desktopNav = page.locator('nav[aria-label="Main Navigation"]');
    await desktopNav.getByRole('button', { name: navLabel }).click();
  }
  await waitForWorkspaceIdle(page);
}

async function prepareSurface(page, breakpoint, surfaceName) {
  if (surfaceName === 'Workspace') {
    return;
  }
  if (surfaceName === 'Trash') {
    await navigateSidebar(page, breakpoint, 'Trash');
    await page.getByRole('button', { name: /Empty trash/i }).waitFor({ state: 'visible', timeout: 10_000 });
    return;
  }
  if (surfaceName === 'NewFolder') {
    await page.getByRole('button', { name: 'New folder' }).click();
    await page.locator('dialog[open]').waitFor({ state: 'visible', timeout: 10_000 });
    await waitForWorkspaceIdle(page);
  }
}

async function cleanupSurface(page, breakpoint, surfaceName) {
  if (surfaceName === 'NewFolder') {
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'hidden', timeout: 10_000 });
    return;
  }
  if (surfaceName === 'Trash') {
    await navigateSidebar(page, breakpoint, 'All files');
  }
}

async function launchChromium() {
  try {
    return await chromium.launch({ headless: true });
  } catch (primaryErr) {
    const message = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
    if (!message.includes("Executable doesn't exist")) {
      throw primaryErr;
    }
    for (const channel of ['chrome', 'msedge']) {
      try {
        return await chromium.launch({ headless: true, channel });
      } catch {
        continue;
      }
    }
    throw primaryErr;
  }
}

export async function runCapture(options) {
  const staticHost = options.url ? null : await startStaticServer(options.distDir);
  const targetUrl = options.url ?? staticHost.url;
  const errors = [];
  const writtenFiles = [];

  let browser = null;
  try {
    browser = await launchChromium();
    for (const [breakpoint, viewport] of Object.entries(VIEWPORTS)) {
      const context = await browser.newContext({ viewport });
      try {
        const page = await context.newPage();

        page.on('pageerror', (err) => {
          errors.push(`[${breakpoint}] pageerror: ${err.message}`);
        });
        page.on('console', (msg) => {
          if (msg.type() === 'error') {
            errors.push(`[${breakpoint}] console.error: ${msg.text()}`);
          }
        });

        await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        await waitForWorkspaceIdle(page);

        for (const theme of THEMES) {
          await applyTheme(page, theme);
          for (const surface of options.surfaces) {
            await prepareSurface(page, breakpoint, surface.name);
            const outputPath = buildCapturePath({
              outDir: options.outDir,
              surface: surface.name,
              state: surface.state,
              breakpoint,
              theme,
            });
            fs.mkdirSync(path.dirname(outputPath), { recursive: true });
            await page.screenshot({ path: outputPath, animations: 'disabled' });
            writtenFiles.push(outputPath);
            await cleanupSurface(page, breakpoint, surface.name);
          }
        }
      } finally {
        await context.close();
      }
    }
  } finally {
    if (browser) {
      await browser.close();
    }
    if (staticHost) {
      await new Promise((resolve) => staticHost.server.close(resolve));
    }
  }

  if (errors.length > 0) {
    throw new Error(`Frontend audit capture encountered runtime errors:\n${errors.join('\n')}`);
  }

  return writtenFiles;
}

async function main() {
  const options = parseCaptureCliArgs(process.argv.slice(2));
  const files = await runCapture(options);
  console.log(`Captured ${files.length} frontend audit screenshots into ${options.outDir}`);
  for (const file of files) {
    console.log(`  - ${path.relative(REPO_ROOT, file)}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
