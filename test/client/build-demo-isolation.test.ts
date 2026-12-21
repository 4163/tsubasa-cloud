import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEMO_BACKDROP_NOOP_VIRTUAL_ID,
  DEMO_NOOP_VIRTUAL_ID,
  FORBIDDEN_STANDARD_BUILD_MARKERS,
  resolveDebugFlag,
  resolveDemoAppEntry,
  resolveDemoModuleImport,
  scanBundleAssetsForForbiddenMarkers,
  stripDemoModulePlugin,
  transformDemoIndexHtml,
} from '../../vite.config.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VITE_BIN = path.join(ROOT_DIR, 'node_modules', 'vite', 'bin', 'vite.js');

let buildRoot: string;
let standardOutput: string;
let demoOutput: string;

function ensureStandardBuildAssets(): string[] {
  const assetsDir = path.join(standardOutput, 'assets');
  return fs.readdirSync(assetsDir).filter((name) => name.endsWith('.js')).sort()
    .map((name) => path.join(assetsDir, name));
}

function ensureDemoBuildHtml(): string {
  return fs.readFileSync(path.join(demoOutput, 'index.html'), 'utf8');
}

function extractBlockTokenColor(source: string, blockMarker: string, tokenName: string): string {
  const start = source.indexOf(blockMarker);
  assert.notEqual(start, -1, `Could not find ${blockMarker} in tokens.stylex.ts`);
  const end = source.indexOf('});', start);
  assert.notEqual(end, -1, `Could not find closing }); for ${blockMarker}`);
  const block = source.slice(start, end);
  const match = new RegExp(`\\b${tokenName}:\\s*'(#[0-9a-fA-F]{6})'`).exec(block);
  assert.ok(match, `Could not extract ${tokenName} from ${blockMarker}`);
  return match[1].toLowerCase();
}

describe('S3-1 build and demo isolation', () => {
  before(() => {
    buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tsubasa-build-isolation-'));
    standardOutput = path.join(buildRoot, 'standard');
    demoOutput = path.join(buildRoot, 'demo');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'TSUBASA_DEBUG'));
    try {
      execFileSync(process.execPath, [VITE_BIN, 'build', '--outDir', standardOutput], { cwd: ROOT_DIR, env, stdio: 'pipe' });
      execFileSync(process.execPath, [VITE_BIN, 'build', '--mode', 'demo', '--outDir', demoOutput], { cwd: ROOT_DIR, env, stdio: 'pipe' });
    } catch (error) {
      fs.rmSync(buildRoot, { recursive: true, force: true });
      throw error;
    }
  });

  after(() => {
    if (buildRoot) fs.rmSync(buildRoot, { recursive: true, force: true });
  });

  const clientApiImporter = path.join(ROOT_DIR, 'src', 'client', 'api.ts');
  const clientShellImporter = path.join(ROOT_DIR, 'src', 'client', 'shell', 'App.tsx');
  const clientFeatureImporter = path.join(
    ROOT_DIR,
    'src',
    'client',
    'features',
    'sidebar',
    'useAccountLifecycle.ts',
  );

  it('intercepts allowed relative and alias demo entrypoints in non-demo builds', () => {
    assert.equal(resolveDemoModuleImport('./demo/index', clientApiImporter, ROOT_DIR), DEMO_NOOP_VIRTUAL_ID);
    assert.equal(resolveDemoModuleImport('./demo/index.js', clientApiImporter, ROOT_DIR), DEMO_NOOP_VIRTUAL_ID);
    assert.equal(resolveDemoModuleImport('./demo/index.ts', clientApiImporter, ROOT_DIR), DEMO_NOOP_VIRTUAL_ID);
    assert.equal(resolveDemoModuleImport('../../demo/index.js', clientFeatureImporter, ROOT_DIR), DEMO_NOOP_VIRTUAL_ID);
    assert.equal(resolveDemoModuleImport('@/client/demo/index', clientApiImporter, ROOT_DIR), DEMO_NOOP_VIRTUAL_ID);
    assert.equal(resolveDemoModuleImport('@/client/demo/index.js', clientApiImporter, ROOT_DIR), DEMO_NOOP_VIRTUAL_ID);

    assert.equal(
      resolveDemoModuleImport('../demo/backdrop', clientShellImporter, ROOT_DIR),
      DEMO_BACKDROP_NOOP_VIRTUAL_ID,
    );
    assert.equal(
      resolveDemoModuleImport('../demo/backdrop.js', clientShellImporter, ROOT_DIR),
      DEMO_BACKDROP_NOOP_VIRTUAL_ID,
    );
    assert.equal(
      resolveDemoModuleImport('@/client/demo/backdrop', clientShellImporter, ROOT_DIR),
      DEMO_BACKDROP_NOOP_VIRTUAL_ID,
    );
    assert.equal(
      resolveDemoModuleImport('@/client/demo/backdrop.tsx', clientApiImporter, ROOT_DIR),
      DEMO_BACKDROP_NOOP_VIRTUAL_ID,
    );

    assert.equal(resolveDemoModuleImport('./utils/demoLink.js', clientApiImporter, ROOT_DIR), null);
    assert.equal(resolveDemoModuleImport('@/client/utils/demoLink.js', clientApiImporter, ROOT_DIR), null);
    assert.equal(
      resolveDemoModuleImport('./demo/index.js', `${clientApiImporter}?dir=/unrelated/path#frag`, ROOT_DIR),
      DEMO_NOOP_VIRTUAL_ID,
    );
  });

  it('fails non-demo builds on direct demo subpath imports', () => {
    const blockedImports: Array<[string, string]> = [
      ['./demo/handlers/index.js', clientApiImporter],
      ['./demo/db.ts', clientApiImporter],
      ['../demo/seed.js', clientShellImporter],
      ['@/client/demo/seed.js', clientShellImporter],
      ['@/client/demo/handlers/index.ts', clientFeatureImporter],
      ['/src/client/demo/transport.ts', clientApiImporter],
    ];

    for (const [specifier, importer] of blockedImports) {
      assert.throws(
        () => resolveDemoModuleImport(specifier, importer, ROOT_DIR),
        /Blocked demo subpath import/,
        `Expected ${specifier} from ${importer} to throw in non-demo build`,
      );
    }
  });

  it('computes __TSUBASA_DEBUG__ correctly for serve, demo, env override, and standard build', () => {
    assert.equal(resolveDebugFlag('serve', 'development', {}), true);
    assert.equal(resolveDebugFlag('build', 'demo', {}), true);
    assert.equal(resolveDebugFlag('build', 'production', { TSUBASA_DEBUG: '1' }), true);
    assert.equal(resolveDebugFlag('build', 'production', {}), false);
    assert.equal(resolveDebugFlag('build', 'production', { TSUBASA_DEBUG: '0' }), false);
  });

  it('detects forbidden demo markers in post-build bundle scanner and generateBundle hook', () => {
    assert.deepEqual(
      scanBundleAssetsForForbiddenMarkers([{ fileName: 'assets/index-abc.js', code: 'console.log("ok")' }]),
      [],
    );

    const leaks = scanBundleAssetsForForbiddenMarkers([
      { fileName: 'assets/a.js', code: 'const db = "tsubasa-demo-v1";' },
      { fileName: 'assets/b.js', code: 'const ch = "tsubasa-demo-sync"; const slug = "hocchan";' },
      { fileName: 'assets/c.js', code: 'const share = "demo-share";' },
    ]);
    assert.deepEqual(
      leaks.map((item) => item.marker),
      [...FORBIDDEN_STANDARD_BUILD_MARKERS],
    );

    const plugin = stripDemoModulePlugin(ROOT_DIR);
    const generateBundle = plugin.generateBundle;
    assert.equal(typeof generateBundle, 'function');

    const recordedErrors: string[] = [];
    const mockContext = {
      error(message: string) {
        recordedErrors.push(message);
        throw new Error(message);
      },
    };

    if (typeof generateBundle === 'function') {
      assert.throws(
        () =>
          generateBundle.call(
            mockContext as never,
            {} as never,
            {
              'assets/leaked.js': {
                type: 'chunk',
                code: 'const leaked = "tsubasa-demo-v1";',
              },
            } as never,
            false,
          ),
        /Demo code leaked into standard build output/,
      );
      assert.equal(recordedErrors.length, 1);
    }
  });

  it('emits zero demo markers and zero __tsubasaDebug leakage in dist/assets/*.js', () => {
    const jsAssetPaths = ensureStandardBuildAssets();
    assert.ok(jsAssetPaths.length > 0, 'Expected at least one JS chunk in dist/assets/');

    const forbiddenInStandardBuild = [...FORBIDDEN_STANDARD_BUILD_MARKERS, '__tsubasaDebug'];
    const assets = jsAssetPaths.map((assetPath) => ({
      fileName: path.relative(ROOT_DIR, assetPath).replace(/\\/g, '/'),
      code: fs.readFileSync(assetPath, 'utf8'),
    }));

    const leaks = scanBundleAssetsForForbiddenMarkers(assets, forbiddenInStandardBuild);
    assert.deepEqual(leaks, [], `Unexpected standard build leaks: ${JSON.stringify(leaks)}`);
  });

  it('rewrites theme storage key and strips icon/font preload links in dist/demo/index.html', () => {
    const demoHtml = ensureDemoBuildHtml();
    assert.ok(
      demoHtml.includes("'tsubasa-demo-theme-choice'"),
      "Expected dist/demo/index.html to contain 'tsubasa-demo-theme-choice'",
    );
    assert.ok(
      !demoHtml.includes("'tsubasa-theme-choice'"),
      "Expected dist/demo/index.html not to contain 'tsubasa-theme-choice'",
    );
    assert.ok(!/href="\/favicon/i.test(demoHtml), 'Expected /favicon* links to be stripped');
    assert.ok(
      !/href="\/apple-touch-icon\.png"/i.test(demoHtml),
      'Expected /apple-touch-icon.png link to be stripped',
    );
    assert.ok(
      !/rel="preload"[^>]*href="\/src\/client\/assets\/fonts\//i.test(demoHtml),
      'Expected /src/client/assets/fonts/* preload links to be stripped',
    );
  });

  it('transforms CRLF index.html without leaving bare CR characters', () => {
    const crlfInput = [
      '<!doctype html>',
      '<head>',
      '  <link rel="icon" href="/favicon.svg" />',
      '',
      '  <link rel="apple-touch-icon" href="/apple-touch-icon.png">',
      '  <link rel="preload" as="font" href="/src/client/assets/fonts/inter.woff2" />',
      "  <script>localStorage.getItem('tsubasa-theme-choice');</script>",
      '</head>',
      '',
    ].join('\r\n');

    const transformed = transformDemoIndexHtml(crlfInput);
    assert.equal(/\r(?!\n)/.test(transformed), false, `Found bare CR in output: ${JSON.stringify(transformed)}`);
    assert.equal(transformed.includes('favicon'), false);
    assert.equal(transformed.includes('apple-touch-icon.png'), false);
    assert.equal(transformed.includes('/src/client/assets/fonts/'), false);
    assert.equal(transformed.includes("'tsubasa-demo-theme-choice'"), true);
    assert.equal(transformed.includes("'tsubasa-theme-choice'"), false);
  });

  it('retains every FORBIDDEN_STANDARD_BUILD_MARKERS entry in dist/demo/assets/*.js', () => {
    ensureDemoBuildHtml();
    const demoAssetsDir = path.join(demoOutput, 'assets');
    const demoAssets = fs
      .readdirSync(demoAssetsDir)
      .filter((name) => name.endsWith('.js'))
      .sort()
      .map((name) => fs.readFileSync(path.join(demoAssetsDir, name), 'utf8'));

    assert.ok(demoAssets.length > 0, 'Expected JS assets in dist/demo/assets/');
    for (const marker of FORBIDDEN_STANDARD_BUILD_MARKERS) {
      assert.ok(
        demoAssets.some((code) => code.includes(marker)),
        `Expected demo bundle marker "${marker}" to survive in dist/demo/assets/*.js`,
      );
    }
  });

  it('keeps index.html inline boot colors aligned with tokens.stylex.ts and theme.ts', () => {
    const tokensSource = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'client', 'tokens.stylex.ts'),
      'utf8',
    );
    const indexHtml = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
    const themeTs = fs.readFileSync(
      path.join(ROOT_DIR, 'src', 'client', 'utils', 'theme.ts'),
      'utf8',
    );

    const lightSurface = extractBlockTokenColor(tokensSource, 'export const colors = stylex.defineVars({', 'surface');
    const lightPrimaryText = extractBlockTokenColor(
      tokensSource,
      'export const colors = stylex.defineVars({',
      'primaryText',
    );
    const darkSurface = extractBlockTokenColor(
      tokensSource,
      'export const darkColors = stylex.createTheme(colors, {',
      'surface',
    );
    const darkPrimaryText = extractBlockTokenColor(
      tokensSource,
      'export const darkColors = stylex.createTheme(colors, {',
      'primaryText',
    );

    assert.ok(
      indexHtml.includes(`document.documentElement.style.backgroundColor = isDark ? '${darkSurface}' : '${lightSurface}';`),
      'index.html boot script backgroundColor must match tokens.stylex.ts surface colors',
    );
    assert.ok(
      indexHtml.includes(`document.documentElement.style.color = isDark ? '${darkPrimaryText}' : '${lightPrimaryText}';`),
      'index.html boot script color must match tokens.stylex.ts primaryText colors',
    );

    const lightRuleMatch = /:root\[data-theme='light'\]\s*\{([^}]*)\}/.exec(indexHtml);
    assert.ok(lightRuleMatch, "Missing :root[data-theme='light'] style rule in index.html");
    assert.ok(lightRuleMatch[1].includes(`background-color: ${lightSurface};`));
    assert.ok(lightRuleMatch[1].includes(`color: ${lightPrimaryText};`));

    const darkRuleMatch = /:root\[data-theme='dark'\]\s*\{([^}]*)\}/.exec(indexHtml);
    assert.ok(darkRuleMatch, "Missing :root[data-theme='dark'] style rule in index.html");
    assert.ok(darkRuleMatch[1].includes(`background-color: ${darkSurface};`));
    assert.ok(darkRuleMatch[1].includes(`color: ${darkPrimaryText};`));

    assert.ok(
      themeTs.includes(`document.documentElement.style.backgroundColor = theme === 'dark' ? '${darkSurface}' : '${lightSurface}';`),
      'theme.ts applyDocumentTheme backgroundColor must match tokens.stylex.ts surface colors',
    );
    assert.ok(
      themeTs.includes(`document.documentElement.style.color = theme === 'dark' ? '${darkPrimaryText}' : '${lightPrimaryText}';`),
      'theme.ts applyDocumentTheme color must match tokens.stylex.ts primaryText colors',
    );
  });

  it('resolves lazyApp to eager App.tsx in demo mode and ignores unrelated imports', () => {
    const mainImporter = path.join(ROOT_DIR, 'src', 'client', 'main.tsx');
    const expectedAppPath = path.resolve(ROOT_DIR, './src/client/shell/App.tsx');

    assert.equal(resolveDemoAppEntry('./shell/lazyApp', mainImporter, ROOT_DIR), expectedAppPath);
    assert.equal(resolveDemoAppEntry('./shell/lazyApp.js', mainImporter, ROOT_DIR), expectedAppPath);
    assert.equal(resolveDemoAppEntry('./shell/lazyApp.ts', mainImporter, ROOT_DIR), expectedAppPath);
    assert.equal(resolveDemoAppEntry('./shell/lazyApp.js?v=1#top', mainImporter, ROOT_DIR), expectedAppPath);
    assert.equal(
      resolveDemoAppEntry('./shell/lazyApp.js', `${mainImporter}?dir=/other/path#frag`, ROOT_DIR),
      expectedAppPath,
    );
    assert.equal(resolveDemoAppEntry('@/client/shell/lazyApp.js', mainImporter, ROOT_DIR), expectedAppPath);
    assert.equal(resolveDemoAppEntry('/src/client/shell/lazyApp.ts', mainImporter, ROOT_DIR), expectedAppPath);
    assert.equal(
      resolveDemoAppEntry(path.join(ROOT_DIR, 'src', 'client', 'shell', 'lazyApp.ts'), mainImporter, ROOT_DIR),
      expectedAppPath,
    );

    assert.equal(resolveDemoAppEntry('./shell/lazyApp.js', undefined, ROOT_DIR), null);
    assert.equal(resolveDemoAppEntry('./shell/lazyApp2.ts', mainImporter, ROOT_DIR), null);
    assert.equal(resolveDemoAppEntry('./shell/App.js', mainImporter, ROOT_DIR), null);
    assert.equal(resolveDemoAppEntry('./utils/lazyAppHelper.js', mainImporter, ROOT_DIR), null);
    assert.equal(resolveDemoAppEntry('react', mainImporter, ROOT_DIR), null);
  });

  it('keeps App lazy in dist/assets/ while bundling App eagerly in dist/demo/assets/', () => {
    const standardAssets = ensureStandardBuildAssets().map((p) => path.basename(p));
    assert.ok(
      standardAssets.some((name) => /^App-[^.]+\.js$/.test(name)),
      `Expected separate lazy App-*.js chunk in dist/assets/, found: ${standardAssets.join(', ')}`,
    );

    ensureDemoBuildHtml();
    const demoAssetsDir = path.join(demoOutput, 'assets');
    const demoAssets = fs.readdirSync(demoAssetsDir).filter((name) => name.endsWith('.js')).sort();
    assert.ok(demoAssets.length > 0, 'Expected JS assets in dist/demo/assets/');
    assert.equal(
      demoAssets.some((name) => /^App-[^.]+\.js$/.test(name)),
      false,
      `Expected no separate lazy App-*.js chunk in dist/demo/assets/, found: ${demoAssets.join(', ')}`,
    );
  });
});
