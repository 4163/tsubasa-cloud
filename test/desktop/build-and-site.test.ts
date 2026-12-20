import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { terminateChildTree } from '../../scripts/package-win.mjs';
import { compareDemoDirectories } from '../../scripts/sync-demo.mjs';
import { getPackageRootDir } from '../../src/server/paths.js';
import { createTempHomeDir, removeTempDir } from '../helpers/serverTestEnv.js';

const REPO_ROOT = getPackageRootDir();
const SITE_ROOT = path.join(REPO_ROOT, 'site');
const HAS_SITE_WORKTREE = fs.existsSync(path.join(SITE_ROOT, 'package.json'));
const TSC_BIN = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const SITE_VITE_BIN = fs.existsSync(path.join(SITE_ROOT, 'node_modules', 'vite', 'bin', 'vite.js'))
  ? path.join(SITE_ROOT, 'node_modules', 'vite', 'bin', 'vite.js')
  : path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const SYNC_DEMO_SCRIPT = path.join(REPO_ROOT, 'scripts', 'sync-demo.mjs');

const DEFAULT_SITE_ORIGIN = 'https://tsubasa.moe.page';
const CUSTOM_SUBPATH_ORIGIN = 'https://example.com/tsubasa-subpath';
const CUSTOM_SUBPATH_BASE = '/tsubasa-subpath/';

const ROOT_TSCONFIGS = [
  'tsconfig.json',
  'tsconfig.server.json',
  'tsconfig.cli.json',
  'tsconfig.electron.json',
  'tsconfig.electron.preload.json',
  'tsconfig.test.json',
] as const;

const REQUIRED_PACKAGING_INPUTS = [
  'dist/electron/main.js',
  'dist/electron/preload.cjs',
  'dist/electron/trayPreload.cjs',
  'dist/cli/index.js',
  'dist/server/index.js',
  'dist/index.html',
  'build/icon.ico',
  'build/icon.png',
  'package.json',
] as const;

const ORIGIN_REWRITTEN_FILES = [
  'index.html',
  path.join('data-policy', 'index.html'),
  'robots.txt',
  'sitemap.xml',
] as const;

const EXPECTED_SUBPATH_CSS_ASSETS = [
  `${CUSTOM_SUBPATH_BASE}fonts/PixelifySans-VariableFont_wght.woff2`,
  `${CUSTOM_SUBPATH_BASE}fonts/Montserrat-VariableFont_wght.woff2`,
  `${CUSTOM_SUBPATH_BASE}assets/svg-r44.svg`,
] as const;

interface CommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

const tempDirs: string[] = [];
const activeChildren = new Set<ChildProcess>();

function allocTempDir(prefix: string): string {
  const dir = createTempHomeDir(prefix);
  tempDirs.push(dir);
  return dir;
}

function trackChild(child: ChildProcess): ChildProcess {
  activeChildren.add(child);
  child.once('exit', () => {
    activeChildren.delete(child);
  });
  return child;
}

function buildSiteEnv(origin: string | null): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^VITE_SITE_ORIGIN$/i.test(key)) {
      delete env[key];
    }
  }
  if (origin !== null) {
    env.VITE_SITE_ORIGIN = origin;
  }
  return env;
}

function runProcess(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    shell?: boolean;
    timeoutMs?: number;
  } = {}
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const child = trackChild(
    spawn(command, [...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: options.env ?? process.env,
      shell: options.shell ?? false,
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

function runNpmScript(scriptName: string, timeoutMs = 120_000): Promise<CommandResult> {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  return runProcess(npmCmd, ['run', scriptName], {
    cwd: REPO_ROOT,
    shell: process.platform === 'win32',
    timeoutMs,
  });
}

function getFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate free loopback port')));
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

function extractCssAssetUrls(distDir: string): string[] {
  const assetsDir = path.join(distDir, 'assets');
  const cssFiles = fs
    .readdirSync(assetsDir)
    .filter((name) => name.endsWith('.css'))
    .sort();
  assert.ok(cssFiles.length > 0, `Expected compiled CSS files in ${assetsDir}`);

  const urls = new Set<string>();
  const urlPattern = /url\(\s*([^)]+?)\s*\)/g;
  for (const cssFile of cssFiles) {
    const content = fs.readFileSync(path.join(assetsDir, cssFile), 'utf8');
    for (const match of content.matchAll(urlPattern)) {
      const raw = match[1]?.trim().replace(/^['"]|['"]$/g, '') ?? '';
      if (!raw || raw.startsWith('data:')) {
        continue;
      }
      urls.add(raw);
    }
  }
  return Array.from(urls).sort();
}

interface PreviewHandle {
  origin: string;
  close(): Promise<void>;
}

async function startSitePreview(outDir: string, siteOrigin: string | null): Promise<PreviewHandle> {
  const port = await getFreePort();
  const previewOrigin = `http://127.0.0.1:${port}`;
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
        env: buildSiteEnv(siteOrigin),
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

  const probeBase = siteOrigin
    ? (() => {
        const pathname = new URL(siteOrigin).pathname.replace(/^\/+|\/+$/g, '');
        return pathname ? `/${pathname}/` : '/';
      })()
    : '/';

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
                `Timed out waiting for vite preview on ${previewOrigin}${probeBase}.\nstdout:\n${Buffer.concat(stdoutChunks).toString('utf8')}\nstderr:\n${Buffer.concat(stderrChunks).toString('utf8')}`
              )
            );
            return;
          }
          try {
            const res = await fetch(`${previewOrigin}${probeBase}`, {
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
    origin: previewOrigin,
    close: async () => {
      await terminateChildTree(child, { timeoutMs: 3_000 });
    },
  };
}

after(async () => {
  const children = Array.from(activeChildren);
  for (const child of children) {
    await terminateChildTree(child, { timeoutMs: 3_000 });
  }
  for (const dir of tempDirs) {
    await removeTempDir(dir);
  }
});

describe('S5-4: Multi-tsconfig, .cjs preload, packaging inputs, and site build', () => {
  describe('multi-tsconfig typecheck', () => {
    it('passes tsc --noEmit across all 6 root tsconfigs', async () => {
      for (const configName of ROOT_TSCONFIGS) {
        const configPath = path.join(REPO_ROOT, configName);
        assert.equal(fs.existsSync(configPath), true, `Missing tsconfig: ${configName}`);
        const res = await runProcess(process.execPath, [TSC_BIN, '--noEmit', '-p', configPath], {
          cwd: REPO_ROOT,
          timeoutMs: 90_000,
        });
        assert.equal(
          res.exitCode,
          0,
          `tsc --noEmit failed for ${configName}:\n${res.stdout}\n${res.stderr}`
        );
      }
    });

    it('passes tsc --noEmit for site/tsconfig.json', { skip: !HAS_SITE_WORKTREE }, async () => {
      const siteTsconfig = path.join(SITE_ROOT, 'tsconfig.json');
      assert.equal(fs.existsSync(siteTsconfig), true, 'Missing site/tsconfig.json');
      const res = await runProcess(process.execPath, [TSC_BIN, '--noEmit', '-p', siteTsconfig], {
        cwd: REPO_ROOT,
        timeoutMs: 90_000,
      });
      assert.equal(
        res.exitCode,
        0,
        `tsc --noEmit failed for site/tsconfig.json:\n${res.stdout}\n${res.stderr}`
      );
    });
  });

  describe('Electron build and CommonJS preload verification', () => {
    it('builds dist/electron/*.cjs preloads without leftover .js files and parses them as CommonJS', async () => {
      const buildRes = await runNpmScript('build:electron');
      assert.equal(
        buildRes.exitCode,
        0,
        `npm run build:electron failed:\n${buildRes.stdout}\n${buildRes.stderr}`
      );

      const electronDist = path.join(REPO_ROOT, 'dist', 'electron');
      const mainJs = path.join(electronDist, 'main.js');
      const preloadCjs = path.join(electronDist, 'preload.cjs');
      const trayPreloadCjs = path.join(electronDist, 'trayPreload.cjs');
      const stalePreloadJs = path.join(electronDist, 'preload.js');
      const staleTrayPreloadJs = path.join(electronDist, 'trayPreload.js');

      assert.equal(fs.existsSync(mainJs), true, 'Missing dist/electron/main.js');
      assert.equal(fs.existsSync(preloadCjs), true, 'Missing dist/electron/preload.cjs');
      assert.equal(fs.existsSync(trayPreloadCjs), true, 'Missing dist/electron/trayPreload.cjs');
      assert.equal(fs.existsSync(stalePreloadJs), false, 'Stale dist/electron/preload.js must be absent');
      assert.equal(
        fs.existsSync(staleTrayPreloadJs),
        false,
        'Stale dist/electron/trayPreload.js must be absent'
      );

      const preloadBuildDir = path.join(REPO_ROOT, '.build', 'electron-preload');
      assert.equal(
        fs.existsSync(preloadBuildDir),
        false,
        '.build/electron-preload must be removed after build:electron'
      );

      const sharedDesktopJs = path.join(REPO_ROOT, 'dist', 'shared', 'desktop.js');
      assert.equal(fs.existsSync(sharedDesktopJs), true, 'Missing dist/shared/desktop.js');
      const sharedDesktopSource = fs.readFileSync(sharedDesktopJs, 'utf8');
      assert.doesNotMatch(
        sharedDesktopSource,
        /\bexports\b/,
        `dist/shared/desktop.js must not contain CommonJS exports:\n${sharedDesktopSource}`
      );
      const sharedDesktopUrl = pathToFileURL(sharedDesktopJs).href;
      const esmImportRes = await runProcess(
        process.execPath,
        ['--input-type=module', '-e', `await import(${JSON.stringify(sharedDesktopUrl)});`],
        { cwd: REPO_ROOT, timeoutMs: 15_000 }
      );
      assert.equal(
        esmImportRes.exitCode,
        0,
        `dist/shared/desktop.js failed ESM import:\n${esmImportRes.stdout}\n${esmImportRes.stderr}`
      );

      for (const cjsPath of [preloadCjs, trayPreloadCjs]) {
        const source = fs.readFileSync(cjsPath, 'utf8');
        assert.ok(source.length > 0, `Preload file is empty: ${cjsPath}`);
        assert.match(source, /require\(["']electron["']\)/, `Expected CommonJS electron require in ${cjsPath}`);
        assert.doesNotThrow(
          () => new vm.Script(Module.wrap(source), { filename: cjsPath }),
          `Preload failed CommonJS Module.wrap parse: ${cjsPath}`
        );

        const checkRes = await runProcess(process.execPath, ['--check', cjsPath], {
          cwd: REPO_ROOT,
          timeoutMs: 15_000,
        });
        assert.equal(
          checkRes.exitCode,
          0,
          `node --check failed for ${cjsPath}:\n${checkRes.stdout}\n${checkRes.stderr}`
        );
      }
    });
  });

  describe('electron-builder.yml packaging inputs', () => {
    it('verifies all required packaging inputs declared in electron-builder.yml exist on disk', async () => {
      const builderConfigPath = path.join(REPO_ROOT, 'electron-builder.yml');
      assert.equal(fs.existsSync(builderConfigPath), true, 'Missing electron-builder.yml');
      const builderConfig = fs.readFileSync(builderConfigPath, 'utf8');
      assert.match(builderConfig, /dist\/\*\*\/\*/);
      assert.match(builderConfig, /package\.json/);
      assert.match(builderConfig, /icon\.ico/);
      assert.match(builderConfig, /icon\.png/);

      const missingBuilds: Array<{ relPath: string; script: string }> = [
        { relPath: 'dist/index.html', script: 'build:web' },
        { relPath: 'dist/server/index.js', script: 'build:server' },
        { relPath: 'dist/cli/index.js', script: 'build:cli' },
        { relPath: 'dist/electron/main.js', script: 'build:electron' },
      ];
      for (const { relPath, script } of missingBuilds) {
        if (!fs.existsSync(path.join(REPO_ROOT, relPath))) {
          const res = await runNpmScript(script);
          assert.equal(
            res.exitCode,
            0,
            `Failed to build missing packaging input (${relPath}) via npm run ${script}:\n${res.stdout}\n${res.stderr}`
          );
        }
      }

      for (const relPath of REQUIRED_PACKAGING_INPUTS) {
        const absPath = path.join(REPO_ROOT, relPath);
        assert.equal(fs.existsSync(absPath), true, `Missing packaging input: ${relPath}`);
        assert.ok(fs.statSync(absPath).size > 0, `Empty packaging input: ${relPath}`);
      }
    });
  });

  describe('site/ build, demo parity, subpath CSS, and preview', { skip: !HAS_SITE_WORKTREE }, () => {
    it('syncs demo bundle, builds default and subpath origins, verifies SHA-256 parity and CSS assets, and validates preview routes', async () => {
      const syncRes = await runNpmScript('sync:demo');
      assert.equal(
        syncRes.exitCode,
        0,
        `npm run sync:demo failed:\n${syncRes.stdout}\n${syncRes.stderr}`
      );

      const checkRes = await runProcess(process.execPath, [SYNC_DEMO_SCRIPT, '--check'], {
        cwd: REPO_ROOT,
        timeoutMs: 30_000,
      });
      assert.equal(
        checkRes.exitCode,
        0,
        `node scripts/sync-demo.mjs --check failed:\n${checkRes.stdout}\n${checkRes.stderr}`
      );

      const defaultDistDir = path.join(SITE_ROOT, 'dist');
      const defaultBuildRes = await runProcess(process.execPath, [SITE_VITE_BIN, 'build'], {
        cwd: SITE_ROOT,
        env: buildSiteEnv(null),
        timeoutMs: 60_000,
      });
      assert.equal(
        defaultBuildRes.exitCode,
        0,
        `site default-origin build failed:\n${defaultBuildRes.stdout}\n${defaultBuildRes.stderr}`
      );

      for (const relFile of ORIGIN_REWRITTEN_FILES) {
        const content = fs.readFileSync(path.join(defaultDistDir, relFile), 'utf8');
        assert.equal(
          content.includes('%VITE_SITE_ORIGIN%'),
          false,
          `Unreplaced %VITE_SITE_ORIGIN% in default site/dist/${relFile}`
        );
        assert.equal(
          content.includes(DEFAULT_SITE_ORIGIN),
          true,
          `Expected default origin ${DEFAULT_SITE_ORIGIN} in site/dist/${relFile}`
        );
      }

      const publicDemoDir = path.join(SITE_ROOT, 'public', 'demo');
      const defaultDemoParity = compareDemoDirectories(
        publicDemoDir,
        path.join(defaultDistDir, 'demo')
      );
      assert.equal(
        defaultDemoParity.ok,
        true,
        `site/dist/demo parity failed: ${defaultDemoParity.errors.join('; ')}`
      );
      assert.ok(defaultDemoParity.fileCount > 0, 'Expected non-empty site/dist/demo bundle');

      const subpathDistDir = allocTempDir('tsubasa-site-subpath-');
      const subpathBuildRes = await runProcess(
        process.execPath,
        [SITE_VITE_BIN, 'build', '--outDir', subpathDistDir, '--emptyOutDir'],
        {
          cwd: SITE_ROOT,
          env: buildSiteEnv(CUSTOM_SUBPATH_ORIGIN),
          timeoutMs: 60_000,
        }
      );
      assert.equal(
        subpathBuildRes.exitCode,
        0,
        `site subpath build failed:\n${subpathBuildRes.stdout}\n${subpathBuildRes.stderr}`
      );

      for (const relFile of ORIGIN_REWRITTEN_FILES) {
        const content = fs.readFileSync(path.join(subpathDistDir, relFile), 'utf8');
        assert.equal(
          content.includes('%VITE_SITE_ORIGIN%'),
          false,
          `Unreplaced %VITE_SITE_ORIGIN% in subpath ${relFile}`
        );
        assert.equal(
          content.includes(CUSTOM_SUBPATH_ORIGIN),
          true,
          `Expected custom origin ${CUSTOM_SUBPATH_ORIGIN} in subpath ${relFile}`
        );
      }

      const subpathIndexHtml = fs.readFileSync(path.join(subpathDistDir, 'index.html'), 'utf8');
      const subpathPolicyHtml = fs.readFileSync(
        path.join(subpathDistDir, 'data-policy', 'index.html'),
        'utf8'
      );
      const subpathRobots = fs.readFileSync(path.join(subpathDistDir, 'robots.txt'), 'utf8');
      const subpathSitemap = fs.readFileSync(path.join(subpathDistDir, 'sitemap.xml'), 'utf8');

      assert.match(
        subpathIndexHtml,
        new RegExp(`<link\\s+rel="canonical"\\s+href="${CUSTOM_SUBPATH_ORIGIN}/"\\s*/?>`)
      );
      assert.match(
        subpathPolicyHtml,
        new RegExp(`<link\\s+rel="canonical"\\s+href="${CUSTOM_SUBPATH_ORIGIN}/data-policy"\\s*/?>`)
      );
      assert.equal(
        subpathRobots.includes(`Sitemap: ${CUSTOM_SUBPATH_ORIGIN}/sitemap.xml`),
        true,
        `Unexpected robots.txt:\n${subpathRobots}`
      );
      assert.equal(
        subpathSitemap.includes(`<loc>${CUSTOM_SUBPATH_ORIGIN}/</loc>`),
        true,
        `Unexpected sitemap.xml:\n${subpathSitemap}`
      );
      assert.equal(
        subpathSitemap.includes(`<loc>${CUSTOM_SUBPATH_ORIGIN}/data-policy</loc>`),
        true,
        `Unexpected sitemap.xml:\n${subpathSitemap}`
      );

      const subpathDemoParity = compareDemoDirectories(
        publicDemoDir,
        path.join(subpathDistDir, 'demo')
      );
      assert.equal(
        subpathDemoParity.ok,
        true,
        `subpath dist/demo parity failed: ${subpathDemoParity.errors.join('; ')}`
      );

      const subpathCssUrls = extractCssAssetUrls(subpathDistDir);
      for (const expectedAsset of EXPECTED_SUBPATH_CSS_ASSETS) {
        assert.equal(
          subpathCssUrls.includes(expectedAsset),
          true,
          `Expected subpath CSS asset ${expectedAsset}; found: ${subpathCssUrls.join(', ')}`
        );
      }
      for (const cssUrl of subpathCssUrls) {
        if (cssUrl.startsWith('/')) {
          assert.equal(
            cssUrl.startsWith(CUSTOM_SUBPATH_BASE),
            true,
            `Root-relative CSS URL missed subpath base ${CUSTOM_SUBPATH_BASE}: ${cssUrl}`
          );
          const relAssetPath = cssUrl.slice(CUSTOM_SUBPATH_BASE.length).split(/[?#]/, 1)[0] ?? '';
          const absAssetPath = path.join(subpathDistDir, relAssetPath);
          assert.equal(
            fs.existsSync(absAssetPath),
            true,
            `Referenced CSS asset missing on disk: ${absAssetPath}`
          );
        }
      }

      const defaultPreview = await startSitePreview(defaultDistDir, null);
      try {
        const policyRes = await fetch(`${defaultPreview.origin}/data-policy`, {
          redirect: 'manual',
        });
        assert.equal(policyRes.status, 200, 'Expected HTTP 200 on /data-policy');
        const policyBody = await policyRes.text();
        assert.match(policyBody, /<!doctype html>/i);
        assert.match(policyBody, /Data Policy/i);

        const demoRedirectRes = await fetch(`${defaultPreview.origin}/demo`, {
          redirect: 'manual',
        });
        assert.equal(demoRedirectRes.status, 302, 'Expected HTTP 302 on /demo');
        assert.equal(demoRedirectRes.headers.get('location'), '/demo/');

        const demoRes = await fetch(`${defaultPreview.origin}/demo/`, { redirect: 'manual' });
        assert.equal(demoRes.status, 200, 'Expected HTTP 200 on /demo/');
        const demoBody = await demoRes.text();
        assert.match(demoBody, /<!doctype html>/i);
      } finally {
        await defaultPreview.close();
      }

      const subpathPreview = await startSitePreview(subpathDistDir, CUSTOM_SUBPATH_ORIGIN);
      try {
        const policyRes = await fetch(`${subpathPreview.origin}${CUSTOM_SUBPATH_BASE}data-policy`, {
          redirect: 'manual',
        });
        assert.equal(policyRes.status, 200, 'Expected HTTP 200 on subpath data-policy');
        const policyBody = await policyRes.text();
        assert.match(policyBody, /<!doctype html>/i);

        const demoRedirectRes = await fetch(`${subpathPreview.origin}${CUSTOM_SUBPATH_BASE}demo`, {
          redirect: 'manual',
        });
        assert.equal(demoRedirectRes.status, 302, 'Expected HTTP 302 on subpath demo');
        assert.equal(demoRedirectRes.headers.get('location'), `${CUSTOM_SUBPATH_BASE}demo/`);

        const demoRes = await fetch(`${subpathPreview.origin}${CUSTOM_SUBPATH_BASE}demo/`, {
          redirect: 'manual',
        });
        assert.equal(demoRes.status, 200, 'Expected HTTP 200 on subpath demo/');
        await demoRes.text();

        for (const cssAssetUrl of subpathCssUrls) {
          if (cssAssetUrl.startsWith('/')) {
            const assetRes = await fetch(`${subpathPreview.origin}${cssAssetUrl}`, {
              redirect: 'manual',
            });
            assert.equal(
              assetRes.status,
              200,
              `Expected HTTP 200 for subpath CSS asset ${cssAssetUrl}`
            );
            const bytes = await assetRes.arrayBuffer();
            assert.ok(bytes.byteLength > 0, `Empty body for subpath CSS asset ${cssAssetUrl}`);
          }
        }
      } finally {
        await subpathPreview.close();
      }
    });
  });
});
