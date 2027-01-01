import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import yauzl from 'yauzl';
import { probePythonInterpreter } from '../../src/cli/lib/extensions.js';
import { toAccountRef } from '../../src/cli/lib/redact.js';
import type { StartedTsubasaServer } from '../../src/server/index.js';
import {
  REPO_ROOT_DIR,
  assertJsonCliContract,
  runCli,
} from '../helpers/cliTestRunner.js';
import {
  createServerTestEnv,
  createTempHomeDir,
  removeTempDir,
  type ServerTestEnv,
} from '../helpers/serverTestEnv.js';

const SNAP_EXTENSION_SRC = path.join(REPO_ROOT_DIR, 'extensions', 'snap-export');
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
const FIXED_TIMESTAMP_SEC = 1_735_689_600;
const FIXED_UPDATED_AT_MS = FIXED_TIMESTAMP_SEC * 1000;

const ACC_ALPHA = 'alpha.owner@example.com';
const ACC_BETA = 'beta.owner@example.com';
const ACC_EMPTY = 'gamma.empty@example.com';
const ACC_OTHER_POOL = 'other.pool@example.com';
const ACC_AMBIG_1 = 'shared.one@example.com';
const ACC_AMBIG_2 = 'shared.two@example.com';
const JS_SCHEME_FOLDER = ' javascript:window.__xss=3';

interface SnapJsonSuccess {
  ok: true;
  output: string;
  variants: string[];
  fileCount: number;
  folderCount: number;
  totalBytes: number;
  warnings: Array<{ code: string; accountRef: string }>;
}

interface SnapJsonError {
  ok: false;
  error: {
    code: string;
    message: string;
    exitCode: number;
    details: unknown;
    hint: string | null;
  };
}

interface SnapDirectoryEntry {
  type: 'directory' | 'file';
  name: string;
  date_formatted: string;
  size_formatted: string;
  path?: string;
  directory_id?: string;
  icon_classes?: string;
  item_id?: number;
  date?: number | string;
  size?: number | string;
}

interface SnapPayload {
  version: string;
  directories: Record<string, SnapDirectoryEntry[]>;
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.equal(typeof value, 'object', `${label} should be an object`);
  assert.notEqual(value, null, `${label} should not be null`);
  assert.equal(Array.isArray(value), false, `${label} should not be an array`);
  return value as Record<string, unknown>;
}

function copySnapExtension(homeDir: string): string {
  const dest = path.join(homeDir, 'extensions', 'snap-export');
  fs.cpSync(SNAP_EXTENSION_SRC, dest, { recursive: true });
  return dest;
}

async function readZipEntries(zipPath: string): Promise<Map<string, Buffer>> {
  const buf = fs.readFileSync(zipPath);
  const zipfile = await yauzl.fromBufferPromise(buf, {
    validateEntrySizes: true,
    strictFileNames: true,
  });
  const entries = new Map<string, Buffer>();
  try {
    for await (const entry of zipfile.eachEntry()) {
      if (entry.fileName.endsWith('/')) {
        entries.set(entry.fileName, Buffer.alloc(0));
        continue;
      }
      const stream = await zipfile.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      entries.set(entry.fileName, Buffer.concat(chunks));
    }
  } finally {
    zipfile.close();
  }
  return entries;
}

function assertNoRawEmails(value: string, label: string): void {
  const match = EMAIL_RE.exec(value);
  assert.equal(match, null, `Raw email "${match?.[0] ?? ''}" leaked in ${label}`);
}

function assertZipCleanOfEmails(entries: Map<string, Buffer>): void {
  for (const [name, data] of entries) {
    assertNoRawEmails(name, `zip entry name ${name}`);
    if (name.endsWith('.png')) {
      continue;
    }
    assertNoRawEmails(data.toString('utf8'), `zip entry ${name}`);
  }
}

function extractDomCacheJson(html: string, label: string): SnapPayload {
  const match = /<script id="dom-cache" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, `${label} must contain #dom-cache script`);
  const raw = match[1];
  assert.equal(raw.includes('</script>'), false, `${label} #dom-cache must escape </script>`);
  assert.equal(raw.includes('<'), false, `${label} #dom-cache must escape '<'`);
  return JSON.parse(raw) as SnapPayload;
}

function assertBase64Css(css: string, label: string): void {
  assert.equal(css.includes('icon-mp3.png'), false, `${label} must not reference icon-mp3.png`);
  assert.equal(css.includes('icon-flac.png'), false, `${label} must not reference icon-flac.png`);
  assert.equal(css.includes('icon-wav.png'), false, `${label} must not reference icon-wav.png`);
  assert.match(css, /#files\s+\.icon-lossy\s+\.name\s*\{[^}]*data:image\/png;base64,/);
  assert.match(css, /#files\s+\.icon-lossless\s+\.name\s*\{[^}]*data:image\/png;base64,/);
  assert.match(css, /#files\s+\.icon-lossless-alt\s+\.name\s*\{[^}]*data:image\/png;base64,/);
}

function assertSafeJsSchemeHref(html: string, label: string): void {
  const match = /<a href="([^"]+)" class="icon icon-directory" title=" javascript:window\.__xss=3">/.exec(html);
  assert.ok(match, `${label} must render the javascript-prefixed folder row`);
  assert.match(match[1], /^#a\d+$/, `${label} must emit a hash-only href for javascript-prefixed folder`);
  assert.equal(/href="[^"]*javascript:/i.test(html), false, `${label} must not emit a javascript: href`);
}

function parseJsonSuccess(stdout: string, stderr: string, exitCode: number | null): SnapJsonSuccess {
  assert.equal(exitCode, 0, `Expected exit 0, got ${exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`);
  const parsed = asRecord(JSON.parse(stdout), 'snap-export stdout JSON');
  assert.equal(parsed.ok, true);
  return parsed as unknown as SnapJsonSuccess;
}

function parseJsonFailure(
  stdout: string,
  stderr: string,
  exitCode: number | null,
  expectedCode: string,
  expectedExitCode: number,
): SnapJsonError {
  assert.equal(exitCode, expectedExitCode, `Expected exit ${expectedExitCode}, got ${exitCode}\nstdout: ${stdout}\nstderr: ${stderr}`);
  assert.equal(stdout.trim(), '', `Expected empty stdout on failure, got: ${stdout}`);
  const parsed = asRecord(JSON.parse(stderr), 'snap-export stderr JSON');
  assert.equal(parsed.ok, false);
  const errorObj = asRecord(parsed.error, 'snap-export error object');
  assert.equal(errorObj.code, expectedCode);
  assert.equal(errorObj.exitCode, expectedExitCode);
  assert.equal(errorObj.details, null);
  assert.ok(errorObj.hint === null || typeof errorObj.hint === 'string');
  return parsed as unknown as SnapJsonError;
}

function seedCatalog(env: ServerTestEnv): void {
  const nowSec = FIXED_TIMESTAMP_SEC;
  const insertPool = env.sqlite.prepare(
    `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  );
  insertPool.run(2, 'Media Archive', 'archive', 2, '_Tsubasa_Pool_2', nowSec, nowSec);
  insertPool.run(3, 'Cold Pool', 'cold', 3, '_Tsubasa_Pool_3', nowSec, nowSec);

  const insertAccount = env.sqlite.prepare(
    `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, sync_state, is_disabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, 16106127360, 0, 'idle', 0, ?, ?)`,
  );
  insertAccount.run(ACC_ALPHA, ACC_ALPHA, 'Alpha', 2, nowSec, nowSec);
  insertAccount.run(ACC_BETA, ACC_BETA, 'Beta', 2, nowSec, nowSec);
  insertAccount.run(ACC_EMPTY, ACC_EMPTY, 'Empty', 2, nowSec, nowSec);
  insertAccount.run(ACC_AMBIG_1, ACC_AMBIG_1, 'Shared One', 2, nowSec, nowSec);
  insertAccount.run(ACC_AMBIG_2, ACC_AMBIG_2, 'Shared Two', 2, nowSec, nowSec);
  insertAccount.run(ACC_OTHER_POOL, ACC_OTHER_POOL, 'Other', 3, nowSec, nowSec);

  const insertFolder = env.sqlite.prepare(
    `INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insertFolder.run('fld-pictures', 2, '/Pictures', 'Pictures', null, nowSec, nowSec);
  insertFolder.run('fld-pictures-photobooks', 2, '/Pictures/Photobooks', 'Photobooks', 'fld-pictures', nowSec, nowSec);
  insertFolder.run('fld-pictures-scans', 2, '/Pictures/Scans', 'Scans', 'fld-pictures', nowSec, nowSec);
  insertFolder.run('fld-empty', 2, '/EmptyDir', 'EmptyDir', null, nowSec, nowSec);
  insertFolder.run('fld-danger', 2, '/<img src=x onerror=1>', '<img src=x onerror=1>', null, nowSec, nowSec);
  insertFolder.run('fld-js-scheme', 2, `/${JS_SCHEME_FOLDER}`, JS_SCHEME_FOLDER, null, nowSec, nowSec);
  insertFolder.run('fld-cold', 3, '/Vault', 'Vault', null, nowSec, nowSec);

  const insertFile = env.sqlite.prepare(
    `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertFile.run('file-root', 2, '/readme.txt', 'readme.txt', 100, 'text/plain', 'aaa1', ACC_ALPHA, 'drv-1', null, 0, nowSec, nowSec);
  insertFile.run('file-photobooks-1', 2, '/Pictures/Photobooks/cover.jpg', 'cover.jpg', 2048, 'image/jpeg', 'aaa2', ACC_ALPHA, 'drv-2', 'fld-pictures-photobooks', 0, nowSec, nowSec);
  insertFile.run('file-scans-1', 2, '/Pictures/Scans/booklet.png', 'booklet.png', 512, 'image/png', 'aaa3', ACC_BETA, 'drv-3', 'fld-pictures-scans', 0, nowSec, nowSec);
  insertFile.run('file-danger', 2, '/<img src=x onerror=1>/bad"<script>&.txt', 'bad"<script>&.txt', 64, 'text/plain', 'aaa4', ACC_BETA, 'drv-4', 'fld-danger', 0, nowSec, nowSec);
  insertFile.run('file-trashed', 2, '/Pictures/Photobooks/deleted.jpg', 'deleted.jpg', 9999, 'image/jpeg', 'aaa5', ACC_ALPHA, 'drv-5', 'fld-pictures-photobooks', 1, nowSec, nowSec);
  insertFile.run('file-cold', 3, '/Vault/secret.bin', 'secret.bin', 333, 'application/octet-stream', 'aaa6', ACC_OTHER_POOL, 'drv-6', 'fld-cold', 0, nowSec, nowSec);
}

function snapEnv(extra?: Record<string, string | undefined>): Record<string, string | undefined> {
  return {
    PYTHONDONTWRITEBYTECODE: '1',
    ...extra,
  };
}

describe('extensions/snap-export end-to-end CLI contract', () => {
  const hasPython = probePythonInterpreter(process.env) !== null;
  const tempDirs: string[] = [];
  let serverEnv: ServerTestEnv | null = null;
  let server: StartedTsubasaServer | null = null;

  function allocTempDir(prefix: string): string {
    const dir = createTempHomeDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  function requireServer(): { env: ServerTestEnv; started: StartedTsubasaServer } {
    assert.ok(serverEnv, 'serverEnv must be initialized');
    assert.ok(server, 'server must be started');
    return { env: serverEnv, started: server };
  }

  before(async () => {
    if (!hasPython) {
      return;
    }
    serverEnv = await createServerTestEnv();
    copySnapExtension(serverEnv.homeDir);
    seedCatalog(serverEnv);
    server = await serverEnv.startServer();
  });

  after(async () => {
    if (serverEnv) {
      await serverEnv.cleanup();
      serverEnv = null;
      server = null;
    }
    for (const dir of tempDirs) {
      await removeTempDir(dir);
    }
  });

  it('discovers snap-export and serves --help without creating tsubasa.db', async (t) => {
    if (!hasPython) {
      t.skip('No Python 3 interpreter installed on this host');
      return;
    }

    const homeDir = allocTempDir('tsubasa-snap-discover-');
    copySnapExtension(homeDir);
    const dbPath = path.join(homeDir, 'data', 'tsubasa.db');

    const listRes = await runCli(['ext', 'list', '--json'], { homeDir, env: snapEnv() });
    const { stdoutJson } = assertJsonCliContract(listRes, { expectExitCode: 0 });
    const listObj = asRecord(stdoutJson, 'ext list');
    const exts = listObj.extensions as Array<Record<string, unknown>>;
    const snapExt = exts.find((item) => item.name === 'snap-export');
    assert.ok(snapExt, 'snap-export must appear in ext list');
    assert.equal(snapExt.runtime, 'python');
    assert.equal(snapExt.minSchemaVersion, 1);
    assert.equal(fs.existsSync(dbPath), false, 'ext list must not create tsubasa.db');

    const helpRes = await runCli(['ext', 'snap-export', '--help'], { homeDir, env: snapEnv() });
    assert.equal(helpRes.exitCode, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--include-account/);
    assert.match(helpRes.stdout, /--exclude-account/);
    assert.match(helpRes.stdout, /--variant/);
    assert.equal(fs.existsSync(dbPath), false, 'snap-export --help must not create tsubasa.db');
  });

  it('exports all variants in HTTP, --local (without hitting HTTP probe port), and dev tsx modes', async (t) => {
    if (!hasPython) {
      t.skip('No Python 3 interpreter installed on this host');
      return;
    }

    const { env, started } = requireServer();
    let decoyHits = 0;
    const decoyServer = http.createServer((_req, res) => {
      decoyHits += 1;
      res.writeHead(500);
      res.end();
    });
    await new Promise<void>((resolve) => decoyServer.listen(0, '127.0.0.1', resolve));
    const decoyAddress = decoyServer.address();
    assert.ok(decoyAddress && typeof decoyAddress !== 'string');

    try {
      const outDir = allocTempDir('tsubasa-snap-modes-');
      const httpZip = path.join(outDir, 'http-all.zip');
      const localZip = path.join(outDir, 'local-all.zip');
      const tsxZip = path.join(outDir, 'snap-archive-pictures-photobooks.zip');

      const httpRes = await runCli(
        ['--server', started.url, 'ext', 'snap-export', 'archive:/', '-o', httpZip, '--json'],
        { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
      );
      const httpSummary = parseJsonSuccess(httpRes.stdout, httpRes.stderr, httpRes.exitCode);
      assertNoRawEmails(httpRes.stdout, 'http stdout');
      assertNoRawEmails(httpRes.stderr, 'http stderr');
      assert.deepEqual(httpSummary.variants, ['multi-page_json', 'multi-page_dom', 'single-file_dom']);
      assert.equal(httpSummary.fileCount, 4);
      assert.equal(httpSummary.folderCount, 6);
      assert.equal(httpSummary.totalBytes, 100 + 2048 + 512 + 64);
      assert.deepEqual(httpSummary.warnings, []);
      assert.equal(path.resolve(httpSummary.output), path.resolve(httpZip));

      const entries = await readZipEntries(httpZip);
      assertZipCleanOfEmails(entries);
      const expectedFiles = [
        'README.txt',
        'LICENSE-snap.txt',
        'multi-page_json/index.html',
        'multi-page_json/snippet.html',
        'multi-page_json/directories.json',
        'multi-page_json/snap-script.js',
        'multi-page_json/snap-style.css',
        'multi-page_json/icon-favicon.png',
        'multi-page_dom/index.html',
        'multi-page_dom/snippet.html',
        'multi-page_dom/snap-script.js',
        'multi-page_dom/snap-style.css',
        'multi-page_dom/icon-favicon.png',
        'single-file_dom/snap.html',
      ];
      assert.deepEqual(Array.from(entries.keys()).sort(), expectedFiles.sort());
      assert.match(entries.get('LICENSE-snap.txt')!.toString('utf8'), /MIT License/);
      assert.match(entries.get('LICENSE-snap.txt')!.toString('utf8'), /2026 x4163/);
      assertBase64Css(entries.get('multi-page_json/snap-style.css')!.toString('utf8'), 'multi-page_json css');
      assertBase64Css(entries.get('multi-page_dom/snap-style.css')!.toString('utf8'), 'multi-page_dom css');

      const jsonPayload = JSON.parse(entries.get('multi-page_json/directories.json')!.toString('utf8')) as SnapPayload;
      const domIndexHtml = entries.get('multi-page_dom/index.html')!.toString('utf8');
      const domSnippetHtml = entries.get('multi-page_dom/snippet.html')!.toString('utf8');
      const singleHtml = entries.get('single-file_dom/snap.html')!.toString('utf8');
      const jsonIndexHtml = entries.get('multi-page_json/index.html')!.toString('utf8');
      const jsonSnippetHtml = entries.get('multi-page_json/snippet.html')!.toString('utf8');

      assertSafeJsSchemeHref(jsonIndexHtml, 'multi-page_json/index.html');
      assertSafeJsSchemeHref(jsonSnippetHtml, 'multi-page_json/snippet.html');
      assertSafeJsSchemeHref(domIndexHtml, 'multi-page_dom/index.html');
      assertSafeJsSchemeHref(domSnippetHtml, 'multi-page_dom/snippet.html');
      assertSafeJsSchemeHref(singleHtml, 'single-file_dom/snap.html');

      const domPayload = extractDomCacheJson(domIndexHtml, 'multi-page_dom/index.html');
      const domSnippetPayload = extractDomCacheJson(domSnippetHtml, 'multi-page_dom/snippet.html');
      const singlePayload = extractDomCacheJson(singleHtml, 'single-file_dom/snap.html');

      assert.equal(jsonPayload.version, domPayload.version);
      assert.equal(domPayload.version, domSnippetPayload.version);
      assert.equal(domPayload.version, singlePayload.version);
      assert.ok(jsonIndexHtml.includes(`<meta name="jsonVersion" content="${jsonPayload.version}">`));
      assert.ok(jsonSnippetHtml.includes(`<meta name="jsonVersion" content="${jsonPayload.version}">`));
      assert.ok(domIndexHtml.includes('Show catalog update time'));
      assert.ok(singleHtml.includes('Show catalog update time'));
      assert.ok(jsonIndexHtml.includes('Show catalog update time'));

      assert.ok(Array.isArray(jsonPayload.directories['.']));
      assert.ok(Array.isArray(jsonPayload.directories['Pictures\\Photobooks']));
      assert.ok(Array.isArray(jsonPayload.directories['Pictures\\Scans']));
      assert.ok(Array.isArray(jsonPayload.directories['EmptyDir']));
      assert.ok(Array.isArray(jsonPayload.directories[JS_SCHEME_FOLDER]));

      const rootFile = jsonPayload.directories['.'].find((e) => e.name === 'readme.txt');
      assert.ok(rootFile);
      assert.equal(rootFile.date, FIXED_UPDATED_AT_MS / 1000);
      assert.equal(rootFile.size, 100);
      const photobookFiles = jsonPayload.directories['Pictures\\Photobooks'].filter((e) => e.type === 'file');
      assert.deepEqual(photobookFiles.map((f) => f.name), ['cover.jpg']);

      const localRes = await runCli(
        ['--local', 'ext', 'snap-export', 'archive:/', '-o', localZip, '--json'],
        {
          homeDir: env.homeDir,
          cwd: outDir,
          env: snapEnv({ PORT: String(decoyAddress.port) }),
        },
      );
      const localSummary = parseJsonSuccess(localRes.stdout, localRes.stderr, localRes.exitCode);
      assert.equal(decoyHits, 0, '--local snap-export must not probe HTTP server');
      assert.equal(localSummary.fileCount, 4);
      assert.equal(localSummary.folderCount, 6);
      assert.equal(localSummary.totalBytes, 100 + 2048 + 512 + 64);

      const tsxRes = await runCli(
        ['--local', 'ext', 'snap-export', 'archive:/Pictures/Photobooks', '--variant', 'single-file_dom', '--json'],
        {
          homeDir: env.homeDir,
          cwd: outDir,
          mode: 'tsx',
          env: snapEnv({ PORT: String(decoyAddress.port) }),
        },
      );
      const tsxSummary = parseJsonSuccess(tsxRes.stdout, tsxRes.stderr, tsxRes.exitCode);
      assert.equal(decoyHits, 0, 'dev tsx --local snap-export must not probe HTTP server');
      assert.deepEqual(tsxSummary.variants, ['single-file_dom']);
      assert.equal(path.resolve(tsxSummary.output), path.resolve(tsxZip));
      const tsxEntries = await readZipEntries(tsxZip);
      assert.deepEqual(
        Array.from(tsxEntries.keys()).sort(),
        ['LICENSE-snap.txt', 'README.txt', 'single-file_dom/snap.html'],
      );
      const photobooksHtml = tsxEntries.get('single-file_dom/snap.html')!.toString('utf8');
      assert.ok(photobooksHtml.includes('<h1>Media Archive/Pictures/Photobooks</h1>'));
      const singleReadme = tsxEntries.get('README.txt')!.toString('utf8');
      assert.ok(singleReadme.includes('single-file_dom/snap.html'));
      assert.equal(singleReadme.includes('multi-page_json'), false);
      assert.equal(singleReadme.includes('multi-page_dom'), false);
    } finally {
      await new Promise<void>((resolve) => decoyServer.close(() => resolve()));
    }
  });

  it('keeps variant prefix for single-variant runs, scopes subdirectories, and handles pool name selectors', async (t) => {
    if (!hasPython) {
      t.skip('No Python 3 interpreter installed on this host');
      return;
    }

    const { env, started } = requireServer();
    const outDir = allocTempDir('tsubasa-snap-variants-');

    const jsonZip = path.join(outDir, 'only-json.zip');
    const jsonRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/Pictures', '--variant', 'multi-page_json', '-o', jsonZip, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    const jsonSummary = parseJsonSuccess(jsonRes.stdout, jsonRes.stderr, jsonRes.exitCode);
    assert.deepEqual(jsonSummary.variants, ['multi-page_json']);
    assert.equal(jsonSummary.fileCount, 2);
    assert.equal(jsonSummary.folderCount, 2);
    assert.equal(jsonSummary.totalBytes, 2048 + 512);

    const jsonEntries = await readZipEntries(jsonZip);
    assert.deepEqual(
      Array.from(jsonEntries.keys()).sort(),
      [
        'LICENSE-snap.txt',
        'README.txt',
        'multi-page_json/directories.json',
        'multi-page_json/icon-favicon.png',
        'multi-page_json/index.html',
        'multi-page_json/snap-script.js',
        'multi-page_json/snap-style.css',
        'multi-page_json/snippet.html',
      ],
    );
    const jsonReadme = jsonEntries.get('README.txt')!.toString('utf8');
    assert.ok(jsonReadme.includes('multi-page_json/index.html'));
    assert.equal(jsonReadme.includes('multi-page_dom'), false);
    assert.equal(jsonReadme.includes('single-file_dom'), false);
    const payload = JSON.parse(jsonEntries.get('multi-page_json/directories.json')!.toString('utf8')) as SnapPayload;
    assert.ok(Array.isArray(payload.directories['Photobooks']), 'subdirectory export must re-root /Pictures/Photobooks to Photobooks');
    assert.equal(payload.directories['Pictures\\Photobooks'], undefined);
    const photobooksDir = payload.directories['.'].find((e) => e.name === 'Photobooks');
    assert.ok(photobooksDir);
    assert.equal(photobooksDir.size, 2048);

    const domZip = path.join(outDir, 'only-dom.zip');
    const domRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', '--pool', 'Media Archive', '/Pictures', '--variant', 'multi-page_dom', '-o', domZip, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    const domSummary = parseJsonSuccess(domRes.stdout, domRes.stderr, domRes.exitCode);
    assert.deepEqual(domSummary.variants, ['multi-page_dom']);
    assert.equal(domSummary.fileCount, 2);
    const domEntries = await readZipEntries(domZip);
    assert.deepEqual(
      Array.from(domEntries.keys()).sort(),
      [
        'LICENSE-snap.txt',
        'README.txt',
        'multi-page_dom/icon-favicon.png',
        'multi-page_dom/index.html',
        'multi-page_dom/snap-script.js',
        'multi-page_dom/snap-style.css',
        'multi-page_dom/snippet.html',
      ],
    );
    const domReadme = domEntries.get('README.txt')!.toString('utf8');
    assert.ok(domReadme.includes('multi-page_dom/index.html'));
    assert.equal(domReadme.includes('multi-page_json'), false);
    assert.equal(domReadme.includes('single-file_dom'), false);
  });

  it('filters union pool accounts by ref/email/prefix, warns on empty include, and escapes dangerous HTML', async (t) => {
    if (!hasPython) {
      t.skip('No Python 3 interpreter installed on this host');
      return;
    }

    const { env, started } = requireServer();
    const outDir = allocTempDir('tsubasa-snap-filter-');

    const alphaRefZip = path.join(outDir, 'alpha-ref.zip');
    const alphaRef = toAccountRef(ACC_ALPHA);
    const emptyRef = toAccountRef(ACC_EMPTY);
    const alphaRes = await runCli(
      [
        '--server',
        started.url,
        'ext',
        'snap-export',
        'archive:/',
        '--variant',
        'multi-page_json',
        '--include-account',
        alphaRef,
        '--include-account',
        ACC_EMPTY,
        '-o',
        alphaRefZip,
        '--json',
      ],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    const alphaSummary = parseJsonSuccess(alphaRes.stdout, alphaRes.stderr, alphaRes.exitCode);
    assertNoRawEmails(alphaRes.stdout, 'alpha include stdout');
    assertNoRawEmails(alphaRes.stderr, 'alpha include stderr');
    assert.equal(alphaSummary.fileCount, 2);
    assert.equal(alphaSummary.folderCount, 2);
    assert.equal(alphaSummary.totalBytes, 100 + 2048);
    assert.deepEqual(alphaSummary.warnings, [{ code: 'ACCOUNT_NO_MATCHES', accountRef: emptyRef }]);

    const alphaEntries = await readZipEntries(alphaRefZip);
    assertZipCleanOfEmails(alphaEntries);
    const alphaPayload = JSON.parse(alphaEntries.get('multi-page_json/directories.json')!.toString('utf8')) as SnapPayload;
    assert.deepEqual(Object.keys(alphaPayload.directories).sort(), ['.', 'Pictures', 'Pictures\\Photobooks']);

    const betaPrefixZip = path.join(outDir, 'beta-prefix.zip');
    const betaRes = await runCli(
      [
        '--server',
        started.url,
        'ext',
        'snap-export',
        'archive:/',
        '--variant',
        'all',
        '--include-account',
        'beta.owner',
        '--title',
        'Safe <b>"Title"</b> </script> & Co',
        '-o',
        betaPrefixZip,
        '--json',
      ],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    const betaSummary = parseJsonSuccess(betaRes.stdout, betaRes.stderr, betaRes.exitCode);
    assert.equal(betaSummary.fileCount, 2);
    assert.equal(betaSummary.folderCount, 3);
    assert.equal(betaSummary.totalBytes, 512 + 64);

    const betaEntries = await readZipEntries(betaPrefixZip);
    assertZipCleanOfEmails(betaEntries);
    const jsonIndex = betaEntries.get('multi-page_json/index.html')!.toString('utf8');
    const jsonSnippet = betaEntries.get('multi-page_json/snippet.html')!.toString('utf8');
    const domIndex = betaEntries.get('multi-page_dom/index.html')!.toString('utf8');
    const singleSnap = betaEntries.get('single-file_dom/snap.html')!.toString('utf8');

    for (const [label, html] of [
      ['multi-page_json/index.html', jsonIndex],
      ['multi-page_json/snippet.html', jsonSnippet],
      ['multi-page_dom/index.html', domIndex],
      ['single-file_dom/snap.html', singleSnap],
    ] as const) {
      assert.equal(html.includes('<b>"Title"</b>'), false, `unescaped title in ${label}`);
      assert.ok(html.includes('Safe &lt;b&gt;&quot;Title&quot;&lt;/b&gt; &lt;/script&gt; &amp; Co'), `missing escaped title in ${label}`);
      assert.equal(html.includes('<img src=x onerror=1>'), false, `unescaped folder name in ${label}`);
      assert.ok(html.includes('&lt;img src=x onerror=1&gt;'), `missing escaped root folder name in ${label}`);
    }
    const betaPayload = extractDomCacheJson(domIndex, 'beta multi-page_dom/index.html');
    const dangerFolder = betaPayload.directories['.'].find((e) => e.name === '<img src=x onerror=1>');
    assert.ok(dangerFolder);
    const dangerFile = betaPayload.directories['<img src=x onerror=1>'].find((e) => e.type === 'file');
    assert.equal(dangerFile?.name, 'bad"<script>&.txt');

    const excludeZip = path.join(outDir, 'exclude-alpha.zip');
    const excludeRes = await runCli(
      [
        '--server',
        started.url,
        'ext',
        'snap-export',
        'archive:/',
        '--variant',
        'multi-page_json',
        '--exclude-account',
        ACC_ALPHA,
        '-o',
        excludeZip,
        '--json',
      ],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    const excludeSummary = parseJsonSuccess(excludeRes.stdout, excludeRes.stderr, excludeRes.exitCode);
    assert.equal(excludeSummary.fileCount, 2);
    assert.equal(excludeSummary.totalBytes, 512 + 64);
    const excludeEntries = await readZipEntries(excludeZip);
    const excludePayload = JSON.parse(excludeEntries.get('multi-page_json/directories.json')!.toString('utf8')) as SnapPayload;
    assert.equal(excludePayload.directories['Pictures\\Photobooks'], undefined, 'empty folder after exclude must be pruned');
    assert.equal(excludePayload.directories['EmptyDir'], undefined, 'empty folder must be pruned when filtered');
  });

  it('supports default output path, --force overwrite guard, and fail-closed negative paths', async (t) => {
    if (!hasPython) {
      t.skip('No Python 3 interpreter installed on this host');
      return;
    }

    const { env, started } = requireServer();
    const outDir = allocTempDir('tsubasa-snap-neg-');
    const defaultZip = path.join(outDir, 'snap-archive.zip');

    const firstRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/', '--variant', 'single-file_dom', '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    const firstSummary = parseJsonSuccess(firstRes.stdout, firstRes.stderr, firstRes.exitCode);
    assert.equal(path.resolve(firstSummary.output), path.resolve(defaultZip));
    assert.equal(fs.existsSync(defaultZip), true);

    const existingBefore = fs.readFileSync(defaultZip);
    const existsRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/', '-o', defaultZip, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    parseJsonFailure(existsRes.stdout, existsRes.stderr, existsRes.exitCode, 'OUTPUT_EXISTS', 4);
    assert.deepEqual(fs.readFileSync(defaultZip), existingBefore, 'OUTPUT_EXISTS must preserve existing ZIP');

    const forceRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/', '--variant', 'multi-page_json', '-o', defaultZip, '--force', '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    const forceSummary = parseJsonSuccess(forceRes.stdout, forceRes.stderr, forceRes.exitCode);
    assert.deepEqual(forceSummary.variants, ['multi-page_json']);

    const conflictOut = path.join(outDir, 'conflict.zip');
    const conflictRes = await runCli(
      [
        '--server',
        started.url,
        'ext',
        'snap-export',
        'archive:/',
        '--include-account',
        ACC_ALPHA,
        '--exclude-account',
        ACC_BETA,
        '-o',
        conflictOut,
        '--json',
      ],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    parseJsonFailure(conflictRes.stdout, conflictRes.stderr, conflictRes.exitCode, 'USAGE_ERROR', 2);
    assert.equal(fs.existsSync(conflictOut), false);

    const ambigOut = path.join(outDir, 'ambig.zip');
    const ambigRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/', '--include-account', 'shared.', '-o', ambigOut, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    const ambigErr = parseJsonFailure(ambigRes.stdout, ambigRes.stderr, ambigRes.exitCode, 'AMBIGUOUS_ACCOUNT_SELECTOR', 2);
    assertNoRawEmails(ambigRes.stderr, 'ambiguous account stderr');
    assert.equal(ambigErr.error.message.includes('[redacted email]'), false, 'masked emails must remain intact');
    assert.match(ambigErr.error.message, /[a-z]\*\*\*[a-z0-9]@e\*\*\*\.com/);
    assert.equal(fs.existsSync(ambigOut), false);

    const unknownOut = path.join(outDir, 'unknown.zip');
    const unknownRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/', '--include-account', 'nobody@example.com', '-o', unknownOut, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    parseJsonFailure(unknownRes.stdout, unknownRes.stderr, unknownRes.exitCode, 'ACCOUNT_NOT_FOUND', 6);
    assertNoRawEmails(unknownRes.stderr, 'unknown account stderr');
    assert.equal(fs.existsSync(unknownOut), false);

    const crossPoolOut = path.join(outDir, 'cross-pool.zip');
    const crossPoolRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/', '--include-account', ACC_OTHER_POOL, '-o', crossPoolOut, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    parseJsonFailure(crossPoolRes.stdout, crossPoolRes.stderr, crossPoolRes.exitCode, 'VALIDATION_ERROR', 2);
    assertNoRawEmails(crossPoolRes.stderr, 'cross-pool stderr');
    assert.equal(fs.existsSync(crossPoolOut), false);

    const emptyOut = path.join(outDir, 'empty-filter.zip');
    const emptyRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/', '--include-account', ACC_EMPTY, '-o', emptyOut, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    const emptyErr = parseJsonFailure(emptyRes.stdout, emptyRes.stderr, emptyRes.exitCode, 'EMPTY_ACCOUNT_FILTER', 4);
    assert.match(emptyErr.error.message, /0 of 4 files matched/);
    assert.equal(fs.existsSync(emptyOut), false);

    const badVariantOut = path.join(outDir, 'bad-variant.zip');
    const badVariantRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/', '--variant', 'bogus', '-o', badVariantOut, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    parseJsonFailure(badVariantRes.stdout, badVariantRes.stderr, badVariantRes.exitCode, 'USAGE_ERROR', 2);
    assert.equal(fs.existsSync(badVariantOut), false);

    const missingTargetOut = path.join(outDir, 'missing.zip');
    const missingTargetRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/NoSuchDir', '-o', missingTargetOut, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    parseJsonFailure(missingTargetRes.stdout, missingTargetRes.stderr, missingTargetRes.exitCode, 'NOT_FOUND', 6);
    assert.equal(fs.existsSync(missingTargetOut), false);

    const fileTargetOut = path.join(outDir, 'file-target.zip');
    const fileTargetRes = await runCli(
      ['--server', started.url, 'ext', 'snap-export', 'archive:/readme.txt', '-o', fileTargetOut, '--json'],
      { homeDir: env.homeDir, cwd: outDir, env: snapEnv() },
    );
    parseJsonFailure(fileTargetRes.stdout, fileTargetRes.stderr, fileTargetRes.exitCode, 'VALIDATION_ERROR', 2);
    assert.equal(fs.existsSync(fileTargetOut), false);
  });
});
