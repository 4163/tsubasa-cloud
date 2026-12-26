import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import stylexPlugin from 'unplugin-stylex/vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SERVER_PORT, DEFAULT_WEB_DEV_PORT } from './src/server/ports.js';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(ROOT_DIR, './package.json'), 'utf8'),
) as { version: string };

export function transformDemoIndexHtml(html: string): string {
  return html
    .replace(/^[ \t]*<link\b[^>]*href="\/(?:favicon[^"]*|apple-touch-icon\.png)"[^>]*\/?>\r?\n?/gm, '')
    .replace(/^[ \t]*<link\b[^>]*rel="preload"[^>]*href="\/src\/client\/assets\/fonts\/[^"]*"[^>]*\/?>\r?\n?/gm, '')
    .replaceAll(
      "localStorage.getItem('tsubasa-theme-choice')",
      "((window.parent !== window && localStorage.getItem('tsubasa-demo-embedded-theme')) || localStorage.getItem('tsubasa-demo-theme-choice'))"
    );
}

function demoHtmlPlugin(): Plugin {
  return {
    name: 'tsubasa-demo-html',
    transformIndexHtml: {
      order: 'pre',
      handler: transformDemoIndexHtml,
    },
  };
}

export const DEMO_NOOP_VIRTUAL_ID = '\0tsubasa-demo-noop';
export const DEMO_BACKDROP_NOOP_VIRTUAL_ID = '\0tsubasa-demo-backdrop-noop';

export const FORBIDDEN_STANDARD_BUILD_MARKERS = [
  'tsubasa-demo-v1',
  'tsubasa-demo-sync',
  'hocchan',
  'demo-share',
] as const;

export interface BundleMarkerLeak {
  fileName: string;
  marker: string;
}

function normalizePathForCompare(filePath: string): string {
  const posix = filePath.replace(/\\/g, '/');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

export function resolveDebugFlag(
  command: string,
  mode: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return command === 'serve' || mode === 'demo' || env.TSUBASA_DEBUG === '1';
}

function resolveSrcSpecifier(
  cleanSource: string,
  importer: string | undefined,
  rootDir: string,
): string | null {
  const srcDir = path.resolve(rootDir, './src');
  if (cleanSource.startsWith('@/')) {
    return path.resolve(srcDir, cleanSource.slice(2));
  }
  if (cleanSource.startsWith('/src/')) {
    return path.resolve(srcDir, cleanSource.slice('/src/'.length));
  }
  if (cleanSource.startsWith('.')) {
    if (!importer) return null;
    const cleanImporter = importer.split(/[?#]/, 1)[0];
    if (!cleanImporter) return null;
    return path.resolve(path.dirname(cleanImporter), cleanSource);
  }
  if (path.isAbsolute(cleanSource)) {
    return path.resolve(cleanSource);
  }
  return null;
}

export function resolveDemoAppEntry(
  source: string,
  importer?: string,
  rootDir: string = ROOT_DIR,
): string | null {
  const cleanSource = source.split(/[?#]/, 1)[0];
  if (!cleanSource.toLowerCase().includes('lazyapp')) return null;

  const srcDir = path.resolve(rootDir, './src');
  const resolved = resolveSrcSpecifier(cleanSource, importer, rootDir);
  if (!resolved) return null;

  const targetBase = normalizePathForCompare(path.resolve(srcDir, './client/shell/lazyApp'));
  const normalizedResolved = normalizePathForCompare(resolved);
  if (
    normalizedResolved === targetBase ||
    normalizedResolved === `${targetBase}.js` ||
    normalizedResolved === `${targetBase}.ts`
  ) {
    return path.resolve(srcDir, './client/shell/App.tsx');
  }
  return null;
}

function demoEagerAppPlugin(rootDir: string = ROOT_DIR): Plugin {
  return {
    name: 'tsubasa-demo-eager-app',
    enforce: 'pre',
    resolveId(source, importer) {
      return resolveDemoAppEntry(source, importer, rootDir);
    },
  };
}

export function resolveDemoModuleImport(
  source: string,
  importer?: string,
  rootDir: string = ROOT_DIR,
): string | null {
  const cleanSource = source.split(/[?#]/, 1)[0];
  if (!cleanSource.toLowerCase().includes('demo')) return null;

  const srcDir = path.resolve(rootDir, './src');
  const demoDir = path.resolve(srcDir, './client/demo');

  const resolved = resolveSrcSpecifier(cleanSource, importer, rootDir);
  if (!resolved) return null;

  const normalizedDemoDir = normalizePathForCompare(demoDir);
  const normalizedResolved = normalizePathForCompare(resolved);

  if (
    normalizedResolved !== normalizedDemoDir &&
    !normalizedResolved.startsWith(`${normalizedDemoDir}/`)
  ) {
    return null;
  }

  const subpath =
    normalizedResolved === normalizedDemoDir
      ? 'index'
      : normalizedResolved.slice(normalizedDemoDir.length + 1);

  if (subpath === 'index' || subpath === 'index.js' || subpath === 'index.ts') {
    return DEMO_NOOP_VIRTUAL_ID;
  }
  if (
    subpath === 'backdrop' ||
    subpath === 'backdrop.js' ||
    subpath === 'backdrop.ts' ||
    subpath === 'backdrop.tsx'
  ) {
    return DEMO_BACKDROP_NOOP_VIRTUAL_ID;
  }

  throw new Error(
    `Blocked demo subpath import "${source}" from "${importer ?? '<unknown>'}" in non-demo build. Route demo code through src/client/demo/index.ts or src/client/demo/backdrop.ts.`,
  );
}

export function scanBundleAssetsForForbiddenMarkers(
  assets: ReadonlyArray<{ fileName: string; code: string }>,
  markers: readonly string[] = FORBIDDEN_STANDARD_BUILD_MARKERS,
): BundleMarkerLeak[] {
  const leaks: BundleMarkerLeak[] = [];
  for (const asset of assets) {
    for (const marker of markers) {
      if (asset.code.includes(marker)) {
        leaks.push({ fileName: asset.fileName, marker });
      }
    }
  }
  return leaks;
}

export function stripDemoModulePlugin(rootDir: string = ROOT_DIR): Plugin {
  return {
    name: 'tsubasa-strip-demo-module',
    enforce: 'pre',
    resolveId(source, importer) {
      return resolveDemoModuleImport(source, importer, rootDir);
    },
    load(id) {
      if (id === DEMO_BACKDROP_NOOP_VIRTUAL_ID) {
        return 'export const DemoWorkspaceBackdrop = () => null;';
      }
      if (id !== DEMO_NOOP_VIRTUAL_ID) return null;
      return [
        'export const createDemoFetch = () => fetch;',
        'export const runDemoUpload = async () => ({ ok: false, error: "Demo mode disabled" });',
        'export const runDemoBatchDownload = async () => ({ ok: false, error: "Demo mode disabled" });',
        'export const authorizeDemoAccount = async () => ({ ok: false, error: "Demo mode disabled" });',
        'export const recordDemoDownload = async () => {};',
        'export const resetDemoState = async () => {};',
        'export const subscribeDemoSync = () => () => {};',
      ].join('\n');
    },
    generateBundle(_options, bundle) {
      const jsAssets: Array<{ fileName: string; code: string }> = [];
      for (const [fileName, output] of Object.entries(bundle)) {
        if (!fileName.endsWith('.js')) continue;
        if (output.type === 'chunk') {
          jsAssets.push({ fileName, code: output.code });
        } else if (output.type === 'asset' && typeof output.source === 'string') {
          jsAssets.push({ fileName, code: output.source });
        }
      }
      const leaks = scanBundleAssetsForForbiddenMarkers(jsAssets);
      if (leaks.length > 0) {
        const details = leaks.map((leak) => `${leak.fileName} contains "${leak.marker}"`).join('; ');
        this.error(`Demo code leaked into standard build output: ${details}`);
      }
    },
  };
}

export default defineConfig(({ command, mode }) => {
  const isDemo = mode === 'demo';
  const isDebug = resolveDebugFlag(command, mode);

  return {
    ...(isDemo ? { base: './', publicDir: false as const } : {}),
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
      __DEMO_MODE__: JSON.stringify(isDemo),
      __TSUBASA_DEBUG__: JSON.stringify(isDebug),
    },
    plugins: [
      ...(isDemo ? [demoHtmlPlugin(), demoEagerAppPlugin()] : [stripDemoModulePlugin()]),
      stylexPlugin({
        stylex: {
          useCSSLayers: true,
        },
      }),
      react(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(ROOT_DIR, './src'),
      },
    },
    build: {
      ...(isDemo ? { outDir: 'dist/demo', emptyOutDir: true } : {}),
      rollupOptions: {
        output: {
          manualChunks(id) {
            const normalized = id.replace(/\\/g, '/');
            if (
              normalized.includes('/node_modules/react/') ||
              normalized.includes('/node_modules/react-dom/') ||
              normalized.includes('/node_modules/scheduler/')
            ) {
              return 'react-vendor';
            }
            if (
              normalized.includes('/node_modules/@tanstack/react-virtual/') ||
              normalized.includes('/node_modules/@tanstack/virtual-core/')
            ) {
              return 'virtualizer';
            }
            if (normalized.includes('/node_modules/hono/')) {
              return 'hono';
            }
          },
        },
      },
    },
    server: {
      port: DEFAULT_WEB_DEV_PORT,
      fs: {
        strict: false,
      },
      proxy: {
        '/api': {
          target: `http://localhost:${DEFAULT_SERVER_PORT}`,
          changeOrigin: true,
        },
      },
    },
  };
});

