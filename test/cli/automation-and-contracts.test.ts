import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createAdaptorServer } from '@hono/node-server';
import ts from 'typescript';
import { handleDownload, parseDownloadArgs } from '../../src/cli/commands/download.js';
import {
  createDefaultGlobalFlags,
  emitSuccess,
  parseGlobalArgs,
  throwHttpError,
  type CliContext,
} from '../../src/cli/context.js';
import {
  buildCliErrorFromHttpResponse,
  CliError,
  defaultErrorCodeForHttpStatus,
  EXIT_CODES,
  mapErrorCodeToExitCode,
} from '../../src/cli/lib/errors.js';
import { formatBytes } from '../../src/cli/lib/format.js';
import { readFolderViewerResponse } from '../../src/cli/lib/folderViewerProgress.js';
import { CLI_HELP_SCHEMA } from '../../src/cli/lib/helpSchema.js';
import { FOLDER_VIEWERS_PATH, type ViewerResult } from '../../src/shared/folderViewerShare.js';
import { MAX_SINGLE_FILE_BYTES } from '../../src/shared/storageLimits.js';
import { acquireWriterLock } from '../../src/server/lock.js';
import type { FolderSummary, DriveFolderMapping } from '../../src/server/storage/catalogQuery.js';
import { toAccountRef } from '../../src/cli/lib/redact.js';
import { InvalidRemoteSelectorError, parseRemoteSelector } from '../../src/cli/lib/selectors.js';
import {
  assertJsonCliContract,
  parseNdjsonLines,
  REPO_ROOT_DIR,
  runCli,
  spawnCli,
  SOURCE_CLI_PATH,
} from '../helpers/cliTestRunner.js';
import { startFakeDriveServer, type FakeDriveServer } from '../helpers/fakeDriveServer.js';
import {
  createServerTestEnv,
  createTempHomeDir,
  removeTempDir,
  type ServerTestEnv,
} from '../helpers/serverTestEnv.js';

const QUOTA_15GB = 15 * 1024 * 1024 * 1024;
const SECRET_EMAIL = 'secret.owner@private-corp.example';

function extractCommandHandlerKeysFromCliIndex(): string[] {
  const sourceText = fs.readFileSync(SOURCE_CLI_PATH, 'utf8');
  const sourceFile = ts.createSourceFile(SOURCE_CLI_PATH, sourceText, ts.ScriptTarget.Latest, true);
  const keys: string[] = [];

  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'COMMAND_HANDLERS' &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const prop of node.initializer.properties) {
        if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
          if (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) {
            keys.push(prop.name.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return keys;
}

describe('S4-5: Automation contract, export parity, non-TTY guards, exit codes, redaction, Windows paths, and help schema', () => {
  let env: ServerTestEnv;
  let fakeDrive: FakeDriveServer;
  let resetDriveRuntimeStateForTests: () => void;
  let authPool: typeof import('../../src/server/drive/core/auth.js').authPool;
  const extraDirs: string[] = [];

  function allocTempDir(prefix: string): string {
    const dir = createTempHomeDir(prefix);
    extraDirs.push(dir);
    return dir;
  }

  before(async () => {
    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({
      env: {
        TSUBASA_DRIVE_ENDPOINT: fakeDrive.url,
        TSUBASA_DRIVE_RETRY_SCALE: '0.001',
      },
    });
    const [debugMod, authMod] = await Promise.all([
      import('../../src/server/drive/debugState.js'),
      import('../../src/server/drive/core/auth.js'),
    ]);
    resetDriveRuntimeStateForTests = debugMod.resetDriveRuntimeStateForTests;
    authPool = authMod.authPool;
  });

  beforeEach(() => {
    fakeDrive.reset();
    env.reset(resetDriveRuntimeStateForTests);
    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.rmSync(oauthDir, { recursive: true, force: true });
    fs.mkdirSync(oauthDir, { recursive: true });
  });

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
    for (const dir of extraDirs) {
      await removeTempDir(dir);
    }
  });

  function seedAccount(accountId: string, email: string, poolId = 1) {
    const handle = fakeDrive.addAccount({
      accountId,
      email,
      quotaLimitBytes: QUOTA_15GB,
    });
    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.mkdirSync(oauthDir, { recursive: true });
    fs.writeFileSync(
      path.join(oauthDir, `${accountId}.json`),
      JSON.stringify({
        installed: {
          client_id: handle.clientId,
          client_secret: handle.clientSecret,
          redirect_uris: ['http://localhost:3001/api/auth/callback'],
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
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, root_folder_id, sync_state)
         VALUES (?, ?, ?, ?, ?, 0, ?, 'idle')`
      )
      .run(accountId, handle.email, handle.displayName, poolId, QUOTA_15GB, handle.rootFolderId);
    return handle;
  }

  it('scopes duplicate groups and refreshes quota while auth diagnostics remain read-only', async () => {
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Archive')").run();
    seedAccount('diagnostic-main', 'diagnostic-main@example.com');
    seedAccount('diagnostic-archive', 'diagnostic-archive@example.com', 2);
    for (const poolId of [1, 2]) {
      for (const index of [0, 1]) {
        env.sqlite.prepare('INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, hash, account_id, drive_file_id) VALUES (?, ?, ?, ?, 3, ?, ?, ?)')
          .run(`duplicate-${poolId}-${index}`, poolId, `/file-${index}`, `file-${index}`, 'same-hash', poolId === 1 ? 'diagnostic-main' : 'diagnostic-archive', `remote-${poolId}-${index}`);
      }
    }
    env.sqlite.prepare("UPDATE accounts SET quota_used_bytes = 12345 WHERE id = 'diagnostic-main'").run();
    const server = await env.startServer();
    const run = async (args: string[]) => assertJsonCliContract(await runCli(['--server', server.url, ...args, '--json'], { homeDir: env.homeDir }), { expectExitCode: 0 });
    try {
      const dupes = await run(['--pool', 'pool-1', 'dupes', '--by', 'hash']);
      assert.equal(dupes.stdoutJson?.groupCount, 1);
      assert.equal(dupes.stdoutJson?.duplicateFileCount, 2);
      const indexed = await run(['account', 'quota', 'diagnostic-main']);
      assert.equal(indexed.stdoutJson?.quotaUsedBytes, 12345);
      assert.equal(indexed.stdoutJson?.refreshed, false);
      const refreshed = await run(['account', 'quota', 'diagnostic-main', '--refresh']);
      assert.equal(refreshed.stdoutJson?.quotaUsedBytes, 0);
      assert.equal(refreshed.stdoutJson?.refreshed, true);
      assert.deepEqual(env.sqlite.prepare("SELECT quota_used_bytes FROM accounts WHERE id = 'diagnostic-main'").get(), { quota_used_bytes: 0 });
      const oauthDir = path.join(env.homeDir, '.oauths');
      const snapshot = () => Object.fromEntries(fs.readdirSync(oauthDir).sort().map((name) => [name, fs.readFileSync(path.join(oauthDir, name), 'utf8')]));
      const before = snapshot();
      const checked = await run(['auth', 'check', 'diagnostic-main']);
      const accounts = checked.stdoutJson?.accounts as Array<{ status: string; hasCredentialFile: boolean; hasTokenFile: boolean }>;
      assert.equal(accounts.length, 1);
      assert.equal(accounts[0].status, 'ok');
      assert.equal(accounts[0].hasCredentialFile, true);
      assert.equal(accounts[0].hasTokenFile, true);
      assert.deepEqual(snapshot(), before);
    } finally {
      await server.close();
    }
  });

  it('retries only the selected accounts outbox and leaves dry runs unchanged', async () => {
    seedAccount('retry-selected', 'retry-selected@example.com');
    seedAccount('retry-other', 'retry-other@example.com');
    const server = await env.startServer();
    const snapshot = () => env.sqlite.prepare('SELECT id, status, attempts, next_retry_at, last_error FROM drive_outbox ORDER BY id').all();
    const run = async (args: string[]) => assertJsonCliContract(await runCli(['--server', server.url, 'outbox', 'retry', '--account', 'retry-selected', ...args, '--json'], { homeDir: env.homeDir }), { expectExitCode: 0 });
    try {
      const { stopOutboxWorker } = await import('../../src/server/drive/outbox/worker.js');
      stopOutboxWorker();
      for (const account of ['retry-selected', 'retry-other']) {
        env.sqlite.prepare("INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json, status, attempts, next_retry_at, last_error) VALUES (?, ?, 1, 'file_delete', '{}', 'dead', 9, 9999999999999, 'failed')").run(account, account);
      }
      const before = snapshot();
      await run(['--dry-run']);
      assert.deepEqual(snapshot(), before);
      const retried = await run([]);
      assert.equal(retried.stdoutJson?.retriedCount, 1);
      assert.deepEqual(snapshot(), [
        { id: 'retry-other', status: 'dead', attempts: 9, next_retry_at: 9999999999999, last_error: 'failed' },
        { id: 'retry-selected', status: 'pending', attempts: 0, next_retry_at: 0, last_error: null },
      ]);
    } finally {
      await server.close();
    }
  });

  it('scopes stored share links and redacts identities unless explicitly requested', async () => {
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Archive')").run();
    seedAccount('links-main', SECRET_EMAIL);
    seedAccount('links-archive', 'archive@example.com', 2);
    const server = await env.startServer();
    const run = (args: string[]) => runCli(['--server', server.url, ...args, '--json'], { homeDir: env.homeDir });
    try {
      const empty = assertJsonCliContract(await run(['share', 'list']), { expectExitCode: 0 });
      assert.deepEqual(empty.stdoutJson?.links, []);
      for (const [id, poolId, account] of [['main', 1, 'links-main'], ['archive', 2, 'links-archive']] as const) {
        env.sqlite.prepare('INSERT INTO folders (id, pool_id, virtual_path, name) VALUES (?, ?, ?, ?)').run(`batch-${id}`, poolId, `/${id}`, id);
        env.sqlite.prepare('INSERT INTO share_links (id, pool_id, batch_folder_name, account_id, drive_folder_id, web_view_link) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, poolId, id, account, `folder-${id}`, `https://drive.google.com/drive/folders/${id}`);
      }
      const masked = await run(['--pool', 'pool-1', 'share', 'list']);
      const contract = assertJsonCliContract<{ links: Array<{ batchFolderName: string; accountEmail: string }> }>(masked, { expectExitCode: 0 });
      assert.ok(contract.stdoutJson);
      assert.deepEqual(contract.stdoutJson.links.map((link) => link.batchFolderName), ['main']);
      assert.equal((masked.stdout + masked.stderr).includes(SECRET_EMAIL), false);
      const visible = assertJsonCliContract<{ links: Array<{ accountEmail: string }> }>(await run(['--pool', 'pool-1', '--show-emails', 'share', 'list']), { expectExitCode: 0 });
      assert.equal(visible.stdoutJson?.links[0].accountEmail, SECRET_EMAIL);
      const archive = assertJsonCliContract<{ links: Array<{ batchFolderName: string }> }>(await run(['--pool', 'archive', 'share', 'list']), { expectExitCode: 0 });
      assert.deepEqual(archive.stdoutJson?.links.map((link) => link.batchFolderName), ['archive']);
    } finally {
      await server.close();
    }
  });

  it('persists account toggles and pool renames while dry runs preserve their state', async () => {
    seedAccount('toggle-account', 'toggle@example.com');
    const server = await env.startServer();
    const run = async (args: string[]) => assertJsonCliContract(await runCli(['--server', server.url, ...args, '--json'], { homeDir: env.homeDir }), { expectExitCode: 0 });
    try {
      await run(['account', 'disable', 'toggle-account', '--dry-run']);
      assert.deepEqual(env.sqlite.prepare("SELECT is_disabled FROM accounts WHERE id = 'toggle-account'").get(), { is_disabled: 0 });
      await run(['account', 'disable', 'toggle-account']);
      assert.deepEqual(env.sqlite.prepare("SELECT is_disabled FROM accounts WHERE id = 'toggle-account'").get(), { is_disabled: 1 });
      await run(['account', 'enable', 'toggle-account', '--dry-run']);
      assert.deepEqual(env.sqlite.prepare("SELECT is_disabled FROM accounts WHERE id = 'toggle-account'").get(), { is_disabled: 1 });
      await run(['account', 'enable', 'toggle-account']);
      assert.deepEqual(env.sqlite.prepare("SELECT is_disabled FROM accounts WHERE id = 'toggle-account'").get(), { is_disabled: 0 });
      const before = env.sqlite.prepare('SELECT name, slug FROM pools WHERE id = 1').get();
      await run(['pool', 'rename', 'pool-1', 'Renamed', '--slug', 'renamed', '--dry-run']);
      assert.deepEqual(env.sqlite.prepare('SELECT name, slug FROM pools WHERE id = 1').get(), before);
      await run(['pool', 'rename', 'pool-1', 'Renamed', '--slug', 'renamed']);
      assert.deepEqual(env.sqlite.prepare('SELECT name, slug FROM pools WHERE id = 1').get(), { name: 'Renamed', slug: 'renamed' });
      const shown = await run(['pool', 'show', 'renamed']);
      const pool = shown.stdoutJson?.pool as { name: string; slug: string; id: number };
      assert.equal(pool.name, 'Renamed');
      assert.equal(pool.slug, 'renamed');
      assert.equal(pool.id, 1);
    } finally {
      await server.close();
    }
  });

  it('tsubasa export: HTTP vs --local JSON/JSONL parity, --fields _type + null fill, RFC 4180 CSV, --trashed, and redaction', async () => {
    const acc = seedAccount('acc_export_1', SECRET_EMAIL, 1);

    env.sqlite
      .prepare(`INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id) VALUES ('fld_docs', 1, '/Docs', 'Docs', NULL)`)
      .run();

    const csvFileName = 'quote, "comma".txt';
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed)
         VALUES ('file_active', 1, ?, ?, 128, 'text/plain', 'abc123', ?, 'drv_active', 'fld_docs', 0)`
      )
      .run(`/Docs/${csvFileName}`, csvFileName, acc.accountId);

    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, folder_id, is_trashed, trashed_at)
         VALUES ('file_trashed', 1, '/Docs/deleted.txt', 'deleted.txt', 64, 'text/plain', 'def456', ?, 'drv_trashed', 'fld_docs', 1, unixepoch())`
      )
      .run(acc.accountId);

    const server = await env.startServer();
    try {
      const httpJsonRes = await runCli(
        ['--server', server.url, 'export', '--format', 'json'],
        { homeDir: env.homeDir }
      );
      const localJsonRes = await runCli(
        ['--local', 'export', '--format', 'json'],
        { homeDir: env.homeDir }
      );

      assert.equal(httpJsonRes.exitCode, 0, httpJsonRes.stderr);
      assert.equal(localJsonRes.exitCode, 0, localJsonRes.stderr);

      const httpDoc = JSON.parse(httpJsonRes.stdout) as {
        entities: string[];
        files: Array<Record<string, unknown>>;
        accounts: Array<Record<string, unknown>>;
        folders: Array<Record<string, unknown>>;
      };
      const localDoc = JSON.parse(localJsonRes.stdout) as {
        entities: string[];
        files: Array<Record<string, unknown>>;
        accounts: Array<Record<string, unknown>>;
        folders: Array<Record<string, unknown>>;
      };

      assert.deepEqual(httpDoc.entities, localDoc.entities);
      assert.deepEqual(httpDoc.files, localDoc.files);
      assert.deepEqual(httpDoc.accounts, localDoc.accounts);
      assert.deepEqual(httpDoc.folders, localDoc.folders);

      assert.equal(httpJsonRes.stdout.includes(SECRET_EMAIL), false);
      assert.equal(localJsonRes.stdout.includes(SECRET_EMAIL), false);

      const showEmailsRes = await runCli(
        ['--server', server.url, '--show-emails', 'export', '--entity', 'accounts', '--format', 'json'],
        { homeDir: env.homeDir }
      );
      assert.equal(showEmailsRes.exitCode, 0, showEmailsRes.stderr);
      assert.ok(showEmailsRes.stdout.includes(SECRET_EMAIL));

      const exportStartedAt = Date.now();
      const httpJsonlRes = await runCli(
        ['--server', server.url, 'export', '--format', 'jsonl'],
        { homeDir: env.homeDir }
      );
      const localJsonlRes = await runCli(
        ['--local', 'export', '--format', 'jsonl'],
        { homeDir: env.homeDir }
      );
      assert.equal(httpJsonlRes.exitCode, 0, httpJsonlRes.stderr);
      assert.equal(localJsonlRes.exitCode, 0, localJsonlRes.stderr);
      function comparableExport(stdout: string) {
        const [first, ...rows] = parseNdjsonLines(stdout);
        assert.equal(first._type, 'meta');
        const { exportedAt, ...meta } = first;
        assert.ok(typeof exportedAt === 'number' && exportedAt >= exportStartedAt && exportedAt <= Date.now());
        assert.equal(stdout.includes(SECRET_EMAIL), false);
        return [meta, ...rows];
      }
      assert.deepEqual(comparableExport(httpJsonlRes.stdout), comparableExport(localJsonlRes.stdout));

      const fieldsRes = await runCli(
        [
          '--server',
          server.url,
          'export',
          '--entity',
          'files',
          '--format',
          'jsonl',
          '--fields',
          'virtualPath,sizeBytes,nonExistentColumn',
        ],
        { homeDir: env.homeDir }
      );
      assert.equal(fieldsRes.exitCode, 0, fieldsRes.stderr);
      const projected = parseNdjsonLines<Record<string, unknown>>(fieldsRes.stdout);
      assert.equal(projected.length, 2);
      assert.equal(projected[0]._type, 'meta');
      assert.equal(projected[1]._type, 'files');
      assert.equal(projected[1].virtualPath, `/Docs/${csvFileName}`);
      assert.equal(projected[1].sizeBytes, 128);
      assert.equal(projected[1].nonExistentColumn, null);

      const csvArgs = ['export', '--entity', 'files', '--format', 'csv', '--fields', 'virtualPath,name,sizeBytes'];
      const httpCsv = await runCli(['--server', server.url, ...csvArgs], { homeDir: env.homeDir });
      const localCsv = await runCli(['--local', ...csvArgs], { homeDir: env.homeDir });
      assert.equal(httpCsv.exitCode, 0, httpCsv.stderr);
      assert.equal(localCsv.exitCode, 0, localCsv.stderr);
      assert.equal(httpCsv.stdout, localCsv.stdout);
      assert.equal(
        httpCsv.stdout,
        'virtualPath,name,sizeBytes\n"/Docs/quote, ""comma"".txt","quote, ""comma"".txt",128\n'
      );

      const trashedInclude = await runCli(
        ['--server', server.url, 'export', '--entity', 'files', '--trashed', 'include', '--format', 'json'],
        { homeDir: env.homeDir }
      );
      const trashedOnly = await runCli(
        ['--server', server.url, 'export', '--entity', 'files', '--trashed', 'only', '--format', 'json'],
        { homeDir: env.homeDir }
      );
      const includeFiles = (JSON.parse(trashedInclude.stdout) as { files: unknown[] }).files;
      const onlyFiles = (JSON.parse(trashedOnly.stdout) as { files: Array<{ name: string }> }).files;
      assert.equal(includeFiles.length, 2);
      assert.equal(onlyFiles.length, 1);
      assert.equal(onlyFiles[0].name, 'deleted.txt');
    } finally {
      await server.close();
    }
  });

  it('preserves argument positions when global flags are removed', () => {
    const parsed = parseGlobalArgs(['--quiet', 'export', '--include', 'folders', '--pool', '1', '--json', 'files']);
    assert.deepEqual(parsed.args, ['export', '--include', 'folders', 'files']);
    assert.deepEqual(parsed.argPositions, [1, 2, 3, 7]);
    assert.equal(parsed.flags.quiet, true);
    assert.equal(parsed.flags.pool, '1');
    assert.equal(parsed.flags.json, true);
    const audit = parseGlobalArgs(['audit', '--local', '--json']);
    assert.deepEqual(audit.args, ['audit', '--local']);
    assert.deepEqual(audit.argPositions, [0, 1]);
    assert.equal(audit.flags.local, false);
    const extension = parseGlobalArgs(['--json', 'ext', 'example', '--quiet', 'value']);
    assert.deepEqual(extension.args, ['ext', 'example', '--quiet', 'value']);
    assert.deepEqual(extension.argPositions, [1, 2, 3, 4]);
    assert.equal(extension.flags.quiet, false);
    const stopped = parseGlobalArgs(['export', '--', '--json', 'files']);
    assert.deepEqual(stopped.args, ['export', '--', '--json', 'files']);
    assert.deepEqual(stopped.argPositions, [0, 1, 2, 3]);
    assert.equal(stopped.flags.json, false);
  });

  it('keeps export CSV hints adjacent and accepts quoted-value and repeated include forms', async () => {
    const server = await env.startServer();
    const includeHint = "If you intended a comma-separated entity list, quote it: --include 'folders,files'. You can also repeat --include: --include folders --include files.";
    const fieldsHint = "If you intended a comma-separated field list, quote it: --fields 'id,name'.";
    const failures: Array<{ args: string[]; token: string; hint: string | null }> = [
      { args: ['--include', 'folders', 'files'], token: 'files', hint: includeHint },
      { args: ['--include=folders', 'files'], token: 'files', hint: includeHint },
      { args: ['--include', 'folders', 'files', 'accounts'], token: 'files', hint: includeHint },
      { args: ['--entity', 'files', '--fields', 'id', 'name'], token: 'name', hint: fieldsHint },
      { args: ['--entity', 'files', '--fields=id', 'name'], token: 'name', hint: fieldsHint },
      { args: ['--include', 'folders', 'typo'], token: 'typo', hint: null },
      { args: ['--include', 'folders', '--unknown'], token: '--unknown', hint: null },
      { args: ['--fields', 'id', '--unknown'], token: '--unknown', hint: null },
      { args: ['--include', 'folders', '--format', 'json', 'files'], token: 'files', hint: null },
      { args: ['--include=folders', '--format=json', 'files'], token: 'files', hint: null },
      { args: ['--fields', 'id', '--entity', 'files', 'name'], token: 'name', hint: null },
      { args: ['--fields=id', '--entity=files', 'name'], token: 'name', hint: null },
    ];
    for (const flagArgs of [['--json'], ['--quiet'], ['-q'], ['--pool', '1'], ['--pool=1']]) {
      for (const includeArgs of [['--include', 'folders'], ['--include=folders']]) {
        failures.push({ args: [...includeArgs, ...flagArgs, 'files'], token: 'files', hint: null });
      }
      for (const fieldsArgs of [['--fields', 'id'], ['--fields=id']]) {
        failures.push({ args: [...fieldsArgs, ...flagArgs, 'name'], token: 'name', hint: null });
      }
    }
    try {
      for (const entry of failures) {
        const result = await runCli(['--server', server.url, 'export', ...entry.args, '--json'], { homeDir: env.homeDir });
        const contract = assertJsonCliContract(result, { expectExitCode: 2 });
        assert.ok(contract.errorEnvelope);
        assert.equal(contract.errorEnvelope.error.code, 'USAGE_ERROR');
        assert.equal(contract.errorEnvelope.error.message, `Unknown argument for export: ${entry.token}`);
        assert.equal(contract.errorEnvelope.error.hint, entry.hint);
      }
      for (const args of [
        ['--include', 'folders,files'],
        ['--include=folders,files'],
        ['--include', 'folders', '--include', 'files'],
      ]) {
        const result = await runCli(['--server', server.url, 'export', ...args, '--json'], { homeDir: env.homeDir });
        const contract = assertJsonCliContract<{ entities: string[] }>(result, { expectExitCode: 0 });
        assert.ok(contract.stdoutJson);
        assert.deepEqual([...contract.stdoutJson.entities].sort(), ['files', 'folders']);
      }
      for (const args of [['--fields', 'id,name'], ['--fields=id,name']]) {
        const result = await runCli(['--server', server.url, 'export', '--entity', 'pools', ...args, '--json'], { homeDir: env.homeDir });
        const contract = assertJsonCliContract<{ pools: Array<Record<string, unknown>> }>(result, { expectExitCode: 0 });
        assert.ok(contract.stdoutJson);
        assert.ok(contract.stdoutJson.pools.length > 0);
        for (const pool of contract.stdoutJson.pools) assert.deepEqual(Object.keys(pool).sort(), ['id', 'name']);
      }
    } finally {
      await server.close();
    }
  });

  it('reports zero planned root sharing for same-pool copy, rename, move and merge previews', async () => {
    const account = seedAccount('preview-account', 'preview@example.com');
    env.sqlite.prepare(`INSERT INTO folders (id, pool_id, virtual_path, name)
      VALUES ('1:/Source', 1, '/Source', 'Source'), ('1:/Destination', 1, '/Destination', 'Destination')`).run();
    env.sqlite.prepare(`INSERT INTO files
      (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id, folder_id)
      VALUES ('preview-child', 1, '/Source/child.txt', 'child.txt', 1, ?, 'remote-child', '1:/Source'),
             ('preview-root', 1, '/root.txt', 'root.txt', 1, ?, 'remote-root', NULL)`)
      .run(account.accountId, account.accountId);
    const readFiles = env.sqlite.prepare('SELECT id, virtual_path, folder_id FROM files ORDER BY id');
    const originalFiles = readFiles.all();
    const originalFolders = env.sqlite.prepare('SELECT * FROM folders ORDER BY id').all();
    const zeroAccess = {
      role: 'reader', scope: 'source_pool_root', pairCount: 0, sourceAccountCount: 0, targetAccountCount: 0,
    };
    const cases = [
      { args: ['cp', '/Source/child.txt', '/Destination'], action: 'copy', merge: false },
      { args: ['mv', '/Source/child.txt', '/Source/renamed.txt'], action: 'rename', merge: false },
      { args: ['mv', '/Source/child.txt', '/Destination'], action: 'move', merge: false },
      { args: ['mv', '/Source/child.txt', '/root.txt', '/Destination'], action: 'move', merge: false },
      { args: ['mv', '/Source', '/Destination', '--merge'], action: 'move', merge: true },
    ];
    const server = await env.startServer();
    try {
      for (const entry of cases) {
        const result = await runCli(['--server', server.url, ...entry.args, '--dry-run', '--json'], { homeDir: env.homeDir });
        const contract = assertJsonCliContract<{
          action: string; dryRun: boolean; merge?: boolean; temporaryAccess: typeof zeroAccess;
        }>(result, { expectExitCode: 0 });
        assert.ok(contract.stdoutJson);
        assert.equal(contract.stdoutJson.action, entry.action);
        assert.equal(contract.stdoutJson.dryRun, true);
        assert.equal(contract.stdoutJson.merge ?? false, entry.merge);
        assert.deepEqual(contract.stdoutJson.temporaryAccess, zeroAccess);
      }
      assert.deepEqual(readFiles.all(), originalFiles);
      assert.deepEqual(env.sqlite.prepare('SELECT * FROM folders ORDER BY id').all(), originalFolders);
      assert.equal(env.sqlite.prepare('SELECT COUNT(*) FROM transfer_jobs').pluck().get(), 0);
      assert.equal(fakeDrive.getRequests().length, 0);
    } finally {
      await server.close();
    }
  });

  it('counts planned root sharing across all assignments without granting permissions', async () => {
    const { planCrossPoolCopy, planCrossPoolMove } = await import('../../src/server/drive/jobs/crossPoolMovePlan.js');
    env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (2, 'Archive', 'archive', '_Archive')").run();
    seedAccount('source-a', 'source-a@example.com');
    seedAccount('source-b', 'source-b@example.com');
    seedAccount('target-a', 'target-a@example.com', 2);
    const insertFile = env.sqlite.prepare(`INSERT INTO files
      (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const seedFile = (id: string, accountId: string, sizeBytes = 1, poolId = 1, virtualPath = `/${id}`) => {
      insertFile.run(id, poolId, virtualPath, path.posix.basename(virtualPath), sizeBytes, accountId, `remote-${id}`);
      return { kind: 'file' as const, id };
    };
    const items = Array.from({ length: 201 }, (_, index) => seedFile(`bulk-${String(index).padStart(3, '0')}`, 'source-a'));
    items.push(seedFile('z-tail', 'source-b'));
    const options = { sourcePoolId: 1, destPoolId: 2, destDir: '/copy', items };
    for (const plan of [await planCrossPoolCopy(options), await planCrossPoolMove(options)]) {
      assert.equal(plan.canProceed, true);
      assert.equal(plan.resolvedItems.length, 200);
      assert.equal(plan.resolvedItemsTruncated, true);
      assert.deepEqual(plan.temporaryAccess, {
        role: 'reader', scope: 'source_pool_root', pairCount: 2, sourceAccountCount: 2, targetAccountCount: 1,
      });
    }
    const firstItem = items[0];
    seedFile('existing', 'target-a', 1, 2, '/copy/bulk-000');
    const skipped = await planCrossPoolCopy({ ...options, items: [firstItem], conflictMode: 'skip' });
    const zeroAccess = { role: 'reader', scope: 'source_pool_root', pairCount: 0, sourceAccountCount: 0, targetAccountCount: 0 };
    assert.equal(skipped.skippedFiles, 1);
    assert.deepEqual(skipped.temporaryAccess, zeroAccess);
    env.sqlite.prepare("INSERT INTO folders (id, pool_id, virtual_path, name) VALUES ('empty', 1, '/empty', 'empty')").run();
    const empty = await planCrossPoolCopy({ ...options, items: [{ kind: 'folder', id: 'empty' }] });
    assert.equal(empty.totalFiles, 0);
    assert.deepEqual(empty.temporaryAccess, zeroAccess);
    await assert.rejects(planCrossPoolCopy({ ...options, items: [] }), /At least one item/);
    const sameAccount = seedFile('same-account', 'target-a');
    assert.deepEqual((await planCrossPoolCopy({ ...options, items: [sameAccount] })).temporaryAccess, zeroAccess);
    env.sqlite.prepare("UPDATE accounts SET quota_used_bytes = quota_limit_bytes WHERE id = 'target-a'").run();
    const blocked = await planCrossPoolCopy({ ...options, items: [items[1]] });
    assert.equal(blocked.canProceed, false);
    assert.deepEqual(blocked.temporaryAccess, zeroAccess);
    env.sqlite.prepare("UPDATE accounts SET quota_used_bytes = 0 WHERE id = 'target-a'").run();
    seedAccount('target-b', 'target-b@example.com', 2);
    const largeItems = [seedFile('large-a', 'source-a', 9_000_000_000), seedFile('large-b', 'source-a', 9_000_000_000)];
    const split = await planCrossPoolCopy({ ...options, items: largeItems });
    assert.equal(split.canProceed, true);
    assert.deepEqual(split.temporaryAccess, {
      role: 'reader', scope: 'source_pool_root', pairCount: 2, sourceAccountCount: 1, targetAccountCount: 2,
    });
    assert.equal(env.sqlite.prepare('SELECT COUNT(*) FROM transfer_jobs').pluck().get(), 0);
    assert.equal(env.sqlite.prepare('SELECT COUNT(*) FROM transfer_job_shares').pluck().get(), 0);
    assert.equal(fakeDrive.getRequests().length, 0);
  });

  it('non-TTY (stdin: ignore) --yes matrix across all 6 destructive commands: exit 2 without --yes, 0 with --dry-run, executes with --yes', async () => {
    const accKeep = seedAccount('acc_destr_keep', 'keep.user@example.com', 1);
    const accRemovable = seedAccount('acc_destr_rm', 'removable.user@example.com', 1);

    const permDriveFile = fakeDrive.seedFile(accKeep.email, {
      id: 'drv_perm_1',
      name: 'perm-target.txt',
      content: 'delete me',
      parents: [accKeep.rootFolderId],
    });
    const trashedDriveFile = fakeDrive.seedFile(accKeep.email, {
      id: 'drv_trash_1',
      name: 'trash-target.txt',
      content: 'purge me',
      parents: [accKeep.rootFolderId],
      trashed: true,
    });

    env.sqlite
      .prepare(
        `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
         VALUES (2, 'Empty Pool', 'empty-pool', 1, 'Tsubasa_Empty', 0),
                (1000000, 'Share Pool', 'share', 1000000, 'Tsubasa_Share', 1)`
      )
      .run();

    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, is_trashed)
         VALUES ('f_perm', 1, '/perm-target.txt', 'perm-target.txt', 9, 'text/plain', ?, ?, 0)`
      )
      .run(accKeep.accountId, permDriveFile.id);

    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, is_trashed, trashed_at)
         VALUES ('f_trash', 1, '/trash-target.txt', 'trash-target.txt', 8, 'text/plain', ?, ?, 1, unixepoch())`
      )
      .run(accKeep.accountId, trashedDriveFile.id);

    env.sqlite
      .prepare(
        `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, drive_file_id, payload_json, status, attempts, last_error)
         VALUES ('ob_drop_1', ?, 1, 'file_trash', 'drv_missing', '{}', 'dead', 5, 'dead op')`
      )
      .run(accKeep.accountId);

    const server = await env.startServer();
    try {
      const destructiveCases: Array<{ label: string; baseArgs: string[] }> = [
        { label: 'rm --permanent', baseArgs: ['rm', '--permanent', '/perm-target.txt'] },
        { label: 'trash purge', baseArgs: ['trash', 'purge'] },
        { label: 'pool delete', baseArgs: ['pool', 'delete', 'empty-pool'] },
        { label: 'account remove', baseArgs: ['account', 'remove', accRemovable.accountId] },
        { label: 'outbox drop', baseArgs: ['outbox', 'drop'] },
        { label: 'share clear', baseArgs: ['share', 'clear'] },
      ];

      for (const tc of destructiveCases) {
        const blocked = await runCli(
          ['--server', server.url, '--json', ...tc.baseArgs],
          { homeDir: env.homeDir, stdin: 'ignore' }
        );
        const blockedCheck = assertJsonCliContract(blocked, { expectExitCode: 2 });
        assert.equal(
          blockedCheck.errorEnvelope?.error.code,
          'CONFIRMATION_REQUIRED',
          `${tc.label}: expected CONFIRMATION_REQUIRED without --yes`
        );

        const dryRun = await runCli(
          ['--server', server.url, '--json', '--dry-run', ...tc.baseArgs],
          { homeDir: env.homeDir, stdin: 'ignore' }
        );
        const dryCheck = assertJsonCliContract<{ dryRun?: boolean }>(dryRun, { expectExitCode: 0 });
        assert.equal(dryCheck.stdoutJson?.dryRun, true, `${tc.label}: expected dryRun: true`);

        const confirmed = await runCli(
          ['--server', server.url, '--json', '--yes', ...tc.baseArgs],
          { homeDir: env.homeDir, stdin: 'ignore' }
        );
        assertJsonCliContract(confirmed, { expectExitCode: 0 });
      }

      const remainingPerm = env.sqlite.prepare(`SELECT COUNT(*) AS c FROM files WHERE id = 'f_perm'`).get() as { c: number };
      const remainingTrash = env.sqlite.prepare(`SELECT COUNT(*) AS c FROM files WHERE id = 'f_trash'`).get() as { c: number };
      const remainingPool = env.sqlite.prepare(`SELECT COUNT(*) AS c FROM pools WHERE slug = 'empty-pool'`).get() as { c: number };
      const remainingAcc = env.sqlite.prepare(`SELECT COUNT(*) AS c FROM accounts WHERE id = ?`).get(accRemovable.accountId) as { c: number };
      const remainingOutbox = env.sqlite.prepare(`SELECT COUNT(*) AS c FROM drive_outbox WHERE id = 'ob_drop_1'`).get() as { c: number };

      assert.equal(remainingPerm.c, 0);
      assert.equal(remainingTrash.c, 0);
      assert.equal(remainingPool.c, 0);
      assert.equal(remainingAcc.c, 0);
      assert.equal(remainingOutbox.c, 0);
    } finally {
      await server.close();
    }
  });

  it('Bug #5 & exit-code 0..6 live matrix: HTTP 429/507/502/503/504 without body code never emit RUNTIME_ERROR', async () => {
    const statusMatrix: Array<{ status: number; code: string; exitCode: number }> = [
      { status: 400, code: 'VALIDATION_ERROR', exitCode: EXIT_CODES.USAGE },
      { status: 422, code: 'VALIDATION_ERROR', exitCode: EXIT_CODES.USAGE },
      { status: 401, code: 'AUTH_ERROR', exitCode: EXIT_CODES.AUTH_UPSTREAM },
      { status: 403, code: 'AUTH_ERROR', exitCode: EXIT_CODES.AUTH_UPSTREAM },
      { status: 404, code: 'NOT_FOUND', exitCode: EXIT_CODES.NOT_FOUND },
      { status: 409, code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT },
      { status: 423, code: 'CONFLICT', exitCode: EXIT_CODES.CONFLICT },
      { status: 429, code: 'QUOTA_EXCEEDED', exitCode: EXIT_CODES.QUOTA },
      { status: 507, code: 'INSUFFICIENT_STORAGE', exitCode: EXIT_CODES.QUOTA },
      { status: 502, code: 'UPSTREAM_ERROR', exitCode: EXIT_CODES.AUTH_UPSTREAM },
      { status: 503, code: 'UPSTREAM_ERROR', exitCode: EXIT_CODES.AUTH_UPSTREAM },
      { status: 504, code: 'UPSTREAM_ERROR', exitCode: EXIT_CODES.AUTH_UPSTREAM },
      { status: 500, code: 'RUNTIME_ERROR', exitCode: EXIT_CODES.RUNTIME },
    ];

    for (const entry of statusMatrix) {
      assert.equal(defaultErrorCodeForHttpStatus(entry.status), entry.code);
      const err = buildCliErrorFromHttpResponse(
        entry.status,
        JSON.stringify({ error: `HTTP ${entry.status} without code` })
      );
      assert.equal(err.code, entry.code);
      assert.equal(err.exitCode, entry.exitCode);
    }

    await assert.rejects(
      () =>
        throwHttpError(
          new Response(JSON.stringify({ error: 'HTTP 429' }), { status: 429 })
        ),
      (thrown: unknown) =>
        thrown instanceof CliError &&
        thrown.code === 'QUOTA_EXCEEDED' &&
        thrown.exitCode === EXIT_CODES.QUOTA
    );

    let nextStubStatus = 500;
    const stubServer = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: 'stub-fp' }));
        return;
      }
      res.writeHead(nextStubStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Synthetic HTTP ${nextStubStatus}` }));
    });
    await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
    const stubAddr = stubServer.address();
    assert.ok(stubAddr && typeof stubAddr !== 'string');
    const stubUrl = `http://127.0.0.1:${stubAddr.port}`;

    try {
      const liveStubChecks: Array<{ status: number; expectedCode: string; expectedExit: number }> = [
        { status: 500, expectedCode: 'RUNTIME_ERROR', expectedExit: 1 },
        { status: 429, expectedCode: 'QUOTA_EXCEEDED', expectedExit: 3 },
        { status: 503, expectedCode: 'UPSTREAM_ERROR', expectedExit: 5 },
      ];

      for (const check of liveStubChecks) {
        nextStubStatus = check.status;
        const res = await runCli(['--server', stubUrl, 'pool', 'list', '--json'], {
          homeDir: env.homeDir,
        });
        const parsed = assertJsonCliContract(res, { expectExitCode: check.expectedExit });
        assert.equal(parsed.errorEnvelope?.error.code, check.expectedCode);
      }
    } finally {
      await new Promise<void>((resolve) => stubServer.close(() => resolve()));
    }

    env.sqlite
      .prepare(
        `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
         VALUES (1000000, 'Share Pool', 'share', 1000000, 'Tsubasa_Share', 1)`
      )
      .run();
    const server = await env.startServer();
    try {
      const exit0 = await runCli(['--server', server.url, 'status', '--json'], { homeDir: env.homeDir });
      assertJsonCliContract(exit0, { expectExitCode: 0 });

      const exit2 = await runCli(['--server', server.url, 'unknown-command-xyz', '--json'], { homeDir: env.homeDir });
      assertJsonCliContract(exit2, { expectExitCode: 2 });

      const exit4 = await runCli(['--server', server.url, 'mkdir', 'share:/blocked', '--json'], { homeDir: env.homeDir });
      assertJsonCliContract(exit4, { expectExitCode: 4 });

      const exit6 = await runCli(['--server', server.url, 'stat', '/missing-file.bin', '--json'], { homeDir: env.homeDir });
      assertJsonCliContract(exit6, { expectExitCode: 6 });
    } finally {
      await server.close();
    }
  });

  it('validates the issued nonce during standalone CLI OAuth and exchanges with PKCE', async () => {
    const homeDir = allocTempDir('tsubasa-cli-local-oauth-');
    const account = fakeDrive.addAccount({ accountId: 'nonce-account', email: 'nonce@example.com' });
    const credentials = path.join(homeDir, 'desktop.json');
    fs.writeFileSync(credentials, JSON.stringify({ installed: {
      client_id: account.clientId, client_secret: account.clientSecret,
      redirect_uris: ['http://localhost'],
    } }));
    const proc = spawnCli(['--local', 'auth', 'add', credentials, '--no-browser', '--json'], {
      homeDir, driveEndpoint: fakeDrive.url, driveRetryScale: '0.001',
    });
    try {
      await proc.waitForOutput('stderr', /"event"\s*:\s*"auth_url"/, 30_000);
      const event = parseNdjsonLines<{ event: string; url: string }>(proc.getStderr()).find((entry) => entry.event === 'auth_url');
      assert.ok(event);
      const authUrl = new URL(event.url);
      const nonce = authUrl.searchParams.get('state');
      assert.match(nonce ?? '', /^[A-Za-z0-9_-]{43}$/);
      const callback = new URL(authUrl.searchParams.get('redirect_uri')!);
      const challenge = authUrl.searchParams.get('code_challenge');
      assert.ok(challenge);
      fakeDrive.issueAuthCode('local-nonce-code', { email: account.email, clientId: account.clientId, codeChallenge: challenge });
      callback.searchParams.set('code', 'local-nonce-code');
      callback.searchParams.set('state', 'nonce-account');
      const wrong = await fetch(callback);
      assert.equal(wrong.status, 400);
      await wrong.body?.cancel();
      callback.searchParams.set('state', nonce!);
      const accepted = await fetch(callback);
      assert.equal(accepted.status, 200);
      await accepted.body?.cancel();
      const result = await proc.waitForExit(30_000);
      const checked = assertJsonCliContract<{ authorized: boolean }>(result, { expectExitCode: 0 });
      assert.equal(checked.stdoutJson?.authorized, true);
    } finally {
      await proc.terminate();
    }
  });

  it('Bug #16: redacts raw emails across stdout, stderr, human text, error envelopes, outbox drop warnings, and keeps auth add stderr clean', async () => {
    const captureEmit = (showEmails: boolean): string => {
      const chunks: Buffer[] = [];
      const out = new PassThrough();
      out.on('data', (c: Buffer) => chunks.push(c));
      const ctx = {
        flags: { ...createDefaultGlobalFlags(), showEmails },
        transport: null as unknown as CliContext['transport'],
        stdout: out as unknown as NodeJS.WriteStream,
        stderr: new PassThrough() as unknown as NodeJS.WriteStream,
        isTTY: false,
      } satisfies CliContext;
      emitSuccess(ctx, { ok: true }, `Owner is ${SECRET_EMAIL}`);
      return Buffer.concat(chunks).toString('utf8');
    };

    const maskedHuman = captureEmit(false);
    assert.equal(maskedHuman.includes(SECRET_EMAIL), false);
    assert.ok(maskedHuman.includes('@'));
    assert.ok(captureEmit(true).includes(SECRET_EMAIL));

    const acc = seedAccount('acc_redact_1', SECRET_EMAIL, 1);
    env.sqlite
      .prepare(
        `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, drive_file_id, payload_json, status, attempts, last_error)
         VALUES ('ob_email_1', ?, 1, 'file_trash', 'drv_x', '{}', 'dead', 5, ?)`
      )
      .run(acc.accountId, `Drive denied ${SECRET_EMAIL}`);

    const server = await env.startServer();
    try {
      for (const cmdArgs of [
        ['account', 'list'],
        ['account', 'list', '--json'],
        ['outbox', 'list'],
        ['outbox', 'list', '--json'],
      ]) {
        const res = await runCli(['--server', server.url, ...cmdArgs], { homeDir: env.homeDir });
        assert.equal(res.exitCode, 0, `${cmdArgs.join(' ')}: ${res.stderr}`);
        assert.equal(res.stdout.includes(SECRET_EMAIL), false, `stdout leaked email on ${cmdArgs.join(' ')}`);
        assert.equal(res.stderr.includes(SECRET_EMAIL), false, `stderr leaked email on ${cmdArgs.join(' ')}`);
      }

      const errJson = await runCli(
        ['--server', server.url, 'stat', `/missing/${SECRET_EMAIL}`, '--json'],
        { homeDir: env.homeDir }
      );
      assertJsonCliContract(errJson, { expectExitCode: 6 });
      assert.equal(errJson.stderr.includes(SECRET_EMAIL), false);

      const errHuman = await runCli(
        ['--server', server.url, 'stat', `/missing/${SECRET_EMAIL}`],
        { homeDir: env.homeDir }
      );
      assert.equal(errHuman.exitCode, 6);
      assert.equal(errHuman.stderr.includes(SECRET_EMAIL), false);

      fakeDrive.registerOAuthClient({
        clientId: 'cli-auth-add-client-id.apps.googleusercontent.com',
        clientSecret: 'cli-auth-add-secret',
        type: 'desktop',
      });
      const credDir = allocTempDir('tsubasa-cli-cred-');
      const credPath = path.join(credDir, 'new-account.json');
      fs.writeFileSync(
        credPath,
        JSON.stringify({
          installed: {
            client_id: 'cli-auth-add-client-id.apps.googleusercontent.com',
            client_secret: 'cli-auth-add-secret',
            redirect_uris: ['http://localhost:3001/api/auth/callback'],
          },
        }),
        'utf8'
      );

      const authJsonRes = await runCli(
        ['--server', server.url, 'auth', 'add', credPath, '--no-browser', '--json'],
        { homeDir: env.homeDir }
      );
      const authJsonCheck = assertJsonCliContract<{ authUrl?: string; authorized?: boolean }>(
        authJsonRes,
        { expectExitCode: 0 }
      );
      assert.equal(authJsonCheck.stderrRecords.length, 0);
      assert.ok(typeof authJsonCheck.stdoutJson?.authUrl === 'string' && authJsonCheck.stdoutJson.authUrl.length > 0);

      const issuedUrl = new URL(authJsonCheck.stdoutJson!.authUrl!);
      assert.match(issuedUrl.searchParams.get('state') ?? '', /^[A-Za-z0-9_-]{43}$/);
      const invalidCallback = new URL('/api/auth/callback', server.url);
      invalidCallback.searchParams.set('code', 'unissued-code');
      invalidCallback.searchParams.set('state', 'new-account');
      const rejected = await fetch(invalidCallback, { redirect: 'manual' });
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json() as { code: string }).code, 'INVALID_OAUTH_STATE');

      const authQuietRes = await runCli(
        ['--server', server.url, 'auth', 'add', credPath, '--no-browser', '--quiet'],
        { homeDir: env.homeDir }
      );
      assert.equal(authQuietRes.exitCode, 0, authQuietRes.stderr);
      assert.equal(authQuietRes.stderr, '');
    } finally {
      await server.close();
    }

    const warnStub = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ service: 'tsubasa-backend', dbFingerprint: 'warn-fp' }));
        return;
      }
      if (req.url?.startsWith('/api/sync/outbox') && req.method === 'DELETE') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            deletedCount: 1,
            droppedPendingCount: 1,
            warning: `Dropped pending op for ${SECRET_EMAIL}; run sync cold.`,
          })
        );
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => warnStub.listen(0, '127.0.0.1', () => resolve()));
    const warnAddr = warnStub.address();
    assert.ok(warnAddr && typeof warnAddr !== 'string');
    const warnUrl = `http://127.0.0.1:${warnAddr.port}`;

    try {
      const humanDrop = await runCli(
        ['--server', warnUrl, 'outbox', 'drop', '--force', '--yes'],
        { homeDir: env.homeDir }
      );
      assert.equal(humanDrop.exitCode, 0, humanDrop.stderr);
      assert.ok(humanDrop.stderr.includes('Warning:'));
      assert.equal(humanDrop.stderr.includes(SECRET_EMAIL), false, 'outbox drop warning leaked raw email');

      const quietDrop = await runCli(
        ['--server', warnUrl, '--quiet', 'outbox', 'drop', '--force', '--yes'],
        { homeDir: env.homeDir }
      );
      assert.equal(quietDrop.exitCode, 0, quietDrop.stderr);
      assert.equal(quietDrop.stderr, '');
    } finally {
      await new Promise<void>((resolve) => warnStub.close(() => resolve()));
    }
  });

  it('Windows local vs remote path boundaries and extension entry drive rejection', async () => {
    assert.deepEqual(parseRemoteSelector('C:\\data\\file.bin'), {
      path: 'C:\\data\\file.bin',
      isRemote: false,
    });
    assert.deepEqual(parseRemoteSelector('C:/data/file.bin'), {
      path: 'C:/data/file.bin',
      isRemote: false,
    });
    assert.deepEqual(parseRemoteSelector('archive:/path/to/file.bin'), {
      pool: 'archive',
      path: '/path/to/file.bin',
      isRemote: true,
    });
    assert.deepEqual(parseRemoteSelector('/literal:name.txt'), {
      path: '/literal:name.txt',
      isRemote: false,
    });
    assert.throws(
      () => parseRemoteSelector('pool-5:archive'),
      (err: unknown) => {
        assert.ok(err instanceof InvalidRemoteSelectorError);
        assert.equal(err.code, 'USAGE_ERROR');
        assert.equal(err.exitCode, 2);
        assert.match(err.hint, /pool-5:\/archive/);
        return true;
      }
    );

    const malformedRes = await runCli(['--local', 'stat', 'pool-5:archive', '--json'], {
      homeDir: env.homeDir,
    });
    const malformedCheck = assertJsonCliContract(malformedRes, { expectExitCode: 2 });
    assert.equal(malformedCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
    assert.match(malformedCheck.errorEnvelope?.error.hint ?? '', /pool-5:\/archive/);

    const remoteRes = await runCli(['--local', 'stat', 'archive:/missing.txt', '--json'], {
      homeDir: env.homeDir,
    });
    const remoteCheck = assertJsonCliContract(remoteRes, { expectExitCode: 6 });
    assert.equal(remoteCheck.errorEnvelope?.error.code, 'POOL_NOT_FOUND');

    const codeCases: Array<[string, number]> = [
      ['DAILY_TRANSFER_CAP', EXIT_CODES.QUOTA],
      ['INSUFFICIENT_STORAGE', EXIT_CODES.QUOTA],
      ['TARGET_STORAGE_EXCEEDED', EXIT_CODES.QUOTA],
      ['IMPORT_ALREADY_ACTIVE', EXIT_CODES.CONFLICT],
      ['IDEMPOTENCY_CONFLICT', EXIT_CODES.CONFLICT],
      ['SOURCE_IDENTITY_MISMATCH', EXIT_CODES.CONFLICT],
      ['STREAM_FALLBACK_REQUIRED', EXIT_CODES.CONFLICT],
      ['SHARES_NOT_REVOKED', EXIT_CODES.CONFLICT],
      ['SOURCE_AUTH_REQUIRED', EXIT_CODES.AUTH_UPSTREAM],
      ['TARGET_AUTH_UNAVAILABLE', EXIT_CODES.AUTH_UPSTREAM],
      ['TARGET_UNAVAILABLE', EXIT_CODES.AUTH_UPSTREAM],
      ['USER_PAUSED', EXIT_CODES.CONFLICT],
      ['DRIVE_RATE_LIMITED', EXIT_CODES.AUTH_UPSTREAM],
      ['SHARE_RATE_LIMITED', EXIT_CODES.AUTH_UPSTREAM],
      ['SHARING_RATE_LIMIT_EXCEEDED', EXIT_CODES.AUTH_UPSTREAM],
      ['SOURCE_QUOTA_EXCEEDED', EXIT_CODES.AUTH_UPSTREAM],
      ['SERVER_SHUTTING_DOWN', EXIT_CODES.AUTH_UPSTREAM],
    ];
    for (const [code, expectedExit] of codeCases) {
      assert.equal(mapErrorCodeToExitCode(code), expectedExit, `Unexpected exit code for ${code}`);
    }
    const rateLimited = buildCliErrorFromHttpResponse(
      429,
      JSON.stringify({
        error: 'Rate limited',
        code: 'DRIVE_RATE_LIMITED',
        details: { retryAfterMs: 3000 },
        hint: 'Retry after backoff',
      })
    );
    assert.equal(rateLimited.exitCode, EXIT_CODES.AUTH_UPSTREAM);
    assert.deepEqual(rateLimited.details, { retryAfterMs: 3000 });
    assert.equal(rateLimited.hint, 'Retry after backoff');
  });

  it('resolves pool display names safely and labels checksums across browse formats', async () => {
    env.sqlite.prepare(
      `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
       VALUES (2, 'Archive Pool', 'archive-two', 2, 'Archive_Two', 0),
              (3, 'ARCHIVE POOL', 'archive-three', 3, 'Archive_Three', 0),
              (4, 'archive-two', 'archive-four', 4, 'Archive_Four', 0),
              (5, '2', 'archive-five', 5, 'Archive_Five', 0)`
    ).run();
    const acc = seedAccount('acc_checksums', 'checksum@example.com', 2);
    env.sqlite.prepare(
      `INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
       VALUES ('checksum-folder', 2, '/Docs', 'Docs', NULL)`
    ).run();
    const checksums = [
      { name: 'md5.bin', hash: 'a'.repeat(32), hashAlgorithm: 'md5' },
      { name: 'sha.bin', hash: 'b'.repeat(64), hashAlgorithm: 'sha256' },
      { name: 'unknown.bin', hash: 'unrecognized', hashAlgorithm: null },
      { name: 'missing.bin', hash: null, hashAlgorithm: null },
    ];
    const insertFile = env.sqlite.prepare(
      `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, is_trashed)
       VALUES (?, 2, ?, ?, 10, 'application/octet-stream', ?, ?, ?, 0)`
    );
    for (const item of checksums) {
      insertFile.run(item.name, `/${item.name}`, item.name, item.hash, acc.accountId, `drive-${item.name}`);
    }
    env.sqlite.prepare(
      `INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
       VALUES ('checksum-download', ?, 'download', 1234, ?)`
    ).run(acc.accountId, Date.now());
    const server = await env.startServer();
    const run = (args: string[], options: { stdin?: string; env?: Record<string, string> } = {}) =>
      runCli(['--server', server.url, ...args], { homeDir: env.homeDir, mode: 'tsx', ...options });
    try {
      const ambiguous = assertJsonCliContract<never>(
        await run(['--pool', 'archive pool', 'find', '--json']), { expectExitCode: 2 }
      );
      assert.equal(ambiguous.errorEnvelope?.error.code, 'AMBIGUOUS_POOL_SELECTOR');
      assert.deepEqual(ambiguous.errorEnvelope?.error.details, {
        candidates: [
          { id: 2, name: 'Archive Pool', slug: 'archive-two' },
          { id: 3, name: 'ARCHIVE POOL', slug: 'archive-three' },
        ],
      });
      env.sqlite.prepare("UPDATE pools SET name = 'Cold Archive' WHERE id = 3").run();
      let foundItems: Array<{
        name: string;
        hash: string | null;
        hashAlgorithm: string | null;
      }> | undefined;
      for (const selector of ['2', 'ARCHIVE-TWO', 'aRcHiVe PoOl']) {
        const found = assertJsonCliContract<{ poolId: number; items: Array<{
          name: string; hash: string | null; hashAlgorithm: string | null;
        }> }>(await run(['--pool', selector, 'find', '--json']), { expectExitCode: 0 });
        assert.equal(found.stdoutJson?.poolId, 2);
        foundItems ??= found.stdoutJson?.items;
      }
      assert.ok(foundItems);
      for (const expected of checksums) {
        const item: { name: string; hash: string | null; hashAlgorithm: string | null } | undefined =
          foundItems.find((candidate) => candidate.name === expected.name);
        assert.ok(item);
        assert.equal(item.hash, expected.hash);
        assert.equal(item.hashAlgorithm, expected.hashAlgorithm);
      }
      const folder: { name: string; hash: string | null; hashAlgorithm: string | null } | undefined =
        foundItems.find((candidate) => candidate.name === 'Docs');
      assert.ok(folder);
      assert.equal(folder.hash, null);
      assert.equal(folder.hashAlgorithm, null);
      const fromEnv = assertJsonCliContract<{ poolId: number }>(
        await run(['find', '--json'], { env: { TSUBASA_POOL: 'Archive Pool' } }), { expectExitCode: 0 }
      );
      assert.equal(fromEnv.stdoutJson?.poolId, 2);
      for (const command of ['find', 'ls']) {
        const result = await run(['--pool', 'Archive Pool', command, '--format', 'jsonl']);
        assert.equal(result.exitCode, 0, result.stderr);
        const items = parseNdjsonLines(result.stdout) as Array<{ name: string; hashAlgorithm: string | null }>;
        assert.equal(items.find((item) => item.name === 'md5.bin')?.hashAlgorithm, 'md5');
        assert.equal(items.find((item) => item.name === 'sha.bin')?.hashAlgorithm, 'sha256');
      }
      const stat = assertJsonCliContract<{ item: { hash: string; hashAlgorithm: string } }>(
        await run(['stat', 'archive-two:/md5.bin', '--json']), { expectExitCode: 0 }
      );
      assert.equal(stat.stdoutJson?.item.hash, 'a'.repeat(32));
      assert.equal(stat.stdoutJson?.item.hashAlgorithm, 'md5');
      const humanStat = await run(['stat', 'archive-two:/sha.bin']);
      assert.equal(humanStat.exitCode, 0, humanStat.stderr);
      assert.match(humanStat.stdout, /Hash:.*\(sha256\)/);
      const account = await run(['account', 'show', acc.accountId]);
      assert.equal(account.exitCode, 0, account.stderr);
      assert.match(account.stdout, /24h Downloaded:\s+1\.2 KiB/);
      const destination = path.join(allocTempDir('tsubasa-batch-preview-'), 'new-directory');
      const batch = assertJsonCliContract<{ files: Array<{ destPath: string }> }>(
        await run(['--pool', 'Archive Pool', 'download', '--stdin', destination, '--dry-run', '--json'],
          { stdin: '/md5.bin\n/sha.bin\n' }), { expectExitCode: 0 }
      );
      assert.deepEqual(batch.stdoutJson?.files.map((file) => file.destPath), [
        path.join(destination, 'md5.bin'), path.join(destination, 'sha.bin'),
      ]);
      assert.equal(fs.existsSync(destination), false);
    } finally {
      await server.close();
    }
  });

  it('stat summarizes indexed folders by default and exposes physical mappings only when requested', async () => {
    const account = seedAccount(SECRET_EMAIL, SECRET_EMAIL);
    env.sqlite.prepare(`INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
      VALUES ('1:/Archive', 1, '/Archive', 'Archive', NULL),
             ('1:/Archive/Nested', 1, '/Archive/Nested', 'Nested', '1:/Archive'),
             ('1:/Empty', 1, '/Empty', 'Empty', NULL)`).run();
    env.sqlite.prepare(`INSERT INTO files
      (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id, folder_id, is_trashed)
      VALUES ('stat-active', 1, '/Archive/Nested/a.bin', 'a.bin', 42, ?, 'remote-active', '1:/Archive/Nested', 0),
             ('stat-trash', 1, '/Archive/trash.bin', 'trash.bin', 900, ?, 'remote-trash', '1:/Archive', 1)`)
      .run(account.accountId, account.accountId);
    env.sqlite.prepare('INSERT INTO drive_folder_paths VALUES (?, ?, ?, ?)')
      .run(account.accountId, account.rootFolderId, 'physical-archive', '/Archive');
    const server = await env.startServer();
    const run = (args: string[]) => runCli(['--server', server.url, ...args], { homeDir: env.homeDir, mode: 'tsx' });
    type FolderPayload = { item: {
      summary: Omit<FolderSummary, 'accounts'> & { accounts: Array<{ accountId: string; accountRef: string; fileCount: number; totalBytes: number }> };
      driveFolders?: Array<DriveFolderMapping & { accountRef: string }>;
    } };
    try {
      const plain = assertJsonCliContract<FolderPayload>(await run(['stat', '/Archive', '--json']), { expectExitCode: 0 });
      assert.ok(plain.stdoutJson);
      assert.equal(plain.stdoutJson.item.summary.fileCount, 1);
      assert.equal(plain.stdoutJson.item.summary.folderCount, 1);
      assert.equal(plain.stdoutJson.item.summary.directSubfolderCount, 1);
      assert.equal(plain.stdoutJson.item.summary.totalBytes, 42);
      assert.equal(plain.stdoutJson.item.summary.largestFileSizeBytes, 42);
      assert.equal(plain.stdoutJson.item.summary.ceilingSizeBytes, MAX_SINGLE_FILE_BYTES);
      assert.equal(plain.stdoutJson.item.summary.exceedsCeilingCount, 0);
      assert.equal(plain.stdoutJson.item.summary.accounts[0].accountRef, toAccountRef(account.accountId));
      assert.equal(JSON.stringify(plain.stdoutJson).includes(SECRET_EMAIL), false);
      assert.equal('driveFolders' in plain.stdoutJson.item, false);
      const mapped = assertJsonCliContract<FolderPayload>(await run(['stat', '/Archive', '--drive-folders', '--json']), { expectExitCode: 0 });
      assert.ok(mapped.stdoutJson?.item.driveFolders);
      assert.equal(mapped.stdoutJson.item.driveFolders.length, 1);
      assert.equal(mapped.stdoutJson.item.driveFolders[0].driveFolderId, 'physical-archive');
      assert.equal(mapped.stdoutJson.item.driveFolders[0].accountRef, toAccountRef(account.accountId));
      assert.equal(JSON.stringify(mapped.stdoutJson).includes(SECRET_EMAIL), false);
      const unmasked = assertJsonCliContract<FolderPayload>(await run(['--show-emails', 'stat', '/Archive', '--drive-folders', '--json']), { expectExitCode: 0 });
      assert.equal(unmasked.stdoutJson?.item.driveFolders?.[0].email, SECRET_EMAIL);
      assert.equal(unmasked.stdoutJson?.item.summary.accounts[0].accountId, SECRET_EMAIL);
      const human = await run(['stat', '/Archive']);
      assert.equal(human.exitCode, 0, human.stderr);
      assert.match(human.stdout, /Files:\s+1 active, recursive/);
      assert.match(human.stdout, /Folders:\s+1 recursive, 1 direct/);
      assert.match(human.stdout, /Accounts:\s+1 hold files/);
      assert.equal(human.stdout.includes('physical-archive'), false);
      const humanMapped = await run(['stat', '/Archive', '--drive-folders']);
      assert.equal(humanMapped.exitCode, 0, humanMapped.stderr);
      assert.match(humanMapped.stdout, /physical-archive/);
      assert.equal(humanMapped.stdout.includes(SECRET_EMAIL), false);
      const empty = assertJsonCliContract<FolderPayload>(await run(['stat', '/Empty', '--drive-folders', '--json']), { expectExitCode: 0 });
      assert.equal(empty.stdoutJson?.item.summary.largestFileSizeBytes, null);
      assert.deepEqual(empty.stdoutJson?.item.driveFolders, []);
      const emptyHuman = await run(['stat', '/Empty', '--drive-folders']);
      assert.equal(emptyHuman.exitCode, 0, emptyHuman.stderr);
      assert.match(emptyHuman.stdout, /Largest:\s+none/);
      assert.match(emptyHuman.stdout, /Drive IDs:\s+none/);
      const fileFlag = assertJsonCliContract(await run(['stat', '/Archive/Nested/a.bin', '--drive-folders', '--json']), { expectExitCode: 2 });
      assert.equal(fileFlag.errorEnvelope?.error.code, 'USAGE_ERROR');
      assertJsonCliContract(await run(['stat', '/missing', '--json']), { expectExitCode: 6 });
      assertJsonCliContract(await run(['stat', '/Archive', '--summary', '--json']), { expectExitCode: 2 });
      assert.equal(fakeDrive.getRequests().length, 0);
    } finally {
      await server.close();
    }
  });

  it('explains temporary access, hash provenance, cleanup retries and quoted export lists in help', () => {
    for (const name of ['cp', 'mv']) {
      const command = CLI_HELP_SCHEMA.commands.find((entry) => entry.name === name);
      assert.ok(command);
      const notes = (command.notes ?? []).join('\n');
      assert.match(notes, /reader access.*whole managed pool folder, including files outside the source path/);
      assert.match(notes, /Revocation runs at job end; failed cleanup is reported as SHARES_NOT_REVOKED/);
      assert.match(notes, /temporaryAccess counts describe planned source pool root sharing/);
    }
    const exportHelp = CLI_HELP_SCHEMA.commands.find((entry) => entry.name === 'export');
    assert.ok(exportHelp);
    const includeHelp = exportHelp.flags?.find((flag) => flag.name === '--include');
    const fieldsHelp = exportHelp.flags?.find((flag) => flag.name === '--fields');
    assert.ok(includeHelp);
    assert.ok(fieldsHelp);
    assert.match(includeHelp.description, /'folders,files'.*Repeat --include/);
    assert.match(fieldsHelp.description, /'id,name'.*requires single --entity/);
    const jobHelp = CLI_HELP_SCHEMA.commands.find((entry) => entry.name === 'job');
    assert.ok(jobHelp);
    const statusHelp = jobHelp.subcommands?.find((entry) => entry.name === 'status');
    const resumeHelp = jobHelp.subcommands?.find((entry) => entry.name === 'resume');
    assert.ok(statusHelp);
    assert.ok(resumeHelp);
    const statusNotes = (statusHelp.notes ?? []).join('\n');
    assert.match(statusNotes, /expectedHash, verifiedHash, and verifiedHashSource/);
    assert.match(statusNotes, /'drive_md5'.*destination MD5/);
    assert.match(statusNotes, /'not_observed' with verifiedHash: null/);
    assert.match(statusNotes, /null for legacy or unverified rows with unknown provenance/);
    assert.match((resumeHelp.notes ?? []).join('\n'), /completed cross-pool transfer, evacuation, or Drive import.*without copying completed files again/);
    const shareHelp = CLI_HELP_SCHEMA.commands.find((entry) => entry.name === 'share');
    assert.ok(shareHelp);
    const grantViewerHelp = shareHelp.subcommands?.find((entry) => entry.name === 'grant-viewer');
    assert.ok(grantViewerHelp);
    assert.ok(grantViewerHelp.flags?.some((flag) => flag.name === '--stdin'));
    const grantNotes = (grantViewerHelp.notes ?? []).join('\n');
    assert.match(grantViewerHelp.description, /Viewer/i);
    assert.match(grantNotes, /whole Drive subtree/i);
    assert.match(grantNotes, /expectedPlanKey/);
    assert.match(grantNotes, /--json.*folder_viewer_progress.*--quiet/);
    const editor = shareHelp.subcommands?.find(entry => entry.name === 'grant-editor');
    assert.ok(editor);
    assert.ok(editor.flags?.some(flag => flag.name === '--stdin'));
    const notes = editor.notes?.join('\n') ?? '';
    assert.match(notes, /whole Drive subtree/);
    assert.match(notes, /--dry-run.*expectedPlanKey.*--yes/);
    assert.match(notes, /--json.*folder_editor_progress.*--quiet/);
  });

  it('enforces share grant-viewer CLI confirmation, --pool prohibition, and loopback-only server check', async () => {
    const validStdin = JSON.stringify({
      serviceAccountEmail: 'bot@example-proj.iam.gserviceaccount.com',
      targets: [{ pool: 'pool-1', path: '/Music' }],
    });
    const remoteBlocked = await runCli(
      ['--server', 'http://192.0.2.10:3001', '--json', '--yes', 'share', 'grant-viewer', '--stdin'],
      { homeDir: env.homeDir, mode: 'tsx', stdin: validStdin }
    );
    const remoteCheck = assertJsonCliContract(remoteBlocked, { expectExitCode: 5 });
    assert.equal(remoteCheck.errorEnvelope?.error.code, 'LOOPBACK_ONLY');

    const poolFlag = await runCli(
      ['--local', '--pool', 'pool-1', '--json', '--dry-run', 'share', 'grant-viewer', '--stdin'],
      { homeDir: env.homeDir, mode: 'tsx', stdin: validStdin }
    );
    assertJsonCliContract(poolFlag, { expectExitCode: 2 });

    const missingYes = await runCli(
      ['--local', '--json', 'share', 'grant-viewer', '--stdin'],
      { homeDir: env.homeDir, mode: 'tsx', stdin: validStdin }
    );
    const confirmCheck = assertJsonCliContract(missingYes, { expectExitCode: 2 });
    assert.equal(confirmCheck.errorEnvelope?.error.code, 'CONFIRMATION_REQUIRED');
  });

  const viewerEmail = 'reader@example-proj.iam.gserviceaccount.com';
  const viewerInput = JSON.stringify({ serviceAccountEmail: viewerEmail, targets: [{ pool: 'pool-1', path: '/' }] });
  const viewerArgs = ['share', 'grant-viewer', '--stdin', '--show-emails'];

  function seedViewerRoot(id = 'viewer-owner') {
    const account = seedAccount(id, `${id}@example.com`);
    const folder = fakeDrive.seedFolder(id, { name: '_pool-1', parents: [account.rootFolderId] });
    env.sqlite.prepare('UPDATE accounts SET root_folder_id = ? WHERE id = ?').run(folder.id, id);
    return folder.id;
  }

  const editorArgs = ['share', 'grant-editor', '--stdin', '--json', '--show-emails'];
  const editorInput = { serviceAccountEmail: 'editor@example-proj.iam.gserviceaccount.com', targets: [{ pool: 'pool-1', path: '/' }] };

  it('guards Editor grants before probing remote servers, rejects role overrides and requires consent and a preview', async () => {
    const homeDir = env.homeDir;
    const stdin = JSON.stringify(editorInput);
    const remote = await runCli([...editorArgs, '--dry-run'], { homeDir, stdin, apiUrl: 'http://192.0.2.10:3001' });
    assert.equal(assertJsonCliContract(remote, { expectExitCode: 5 }).errorEnvelope?.error.code, 'LOOPBACK_ONLY');
    const invalid: Array<[string[], string, string]> = [
      [[], stdin, 'CONFIRMATION_REQUIRED'],
      [['--yes'], stdin, 'VALIDATION_ERROR'],
      [['--dry-run'], JSON.stringify({ ...editorInput, role: 'reader' }), 'VALIDATION_ERROR'],
      [['--dry-run', '--pool', 'pool-1'], stdin, 'USAGE_ERROR'],
      [['--dry-run', editorInput.serviceAccountEmail], stdin, 'USAGE_ERROR'],
    ];
    for (const [flags, payload, code] of invalid) {
      const result = await runCli(['--local', ...editorArgs, ...flags], { homeDir, stdin: payload, driveEndpoint: fakeDrive.url });
      assert.equal(assertJsonCliContract(result, { expectExitCode: 2 }).errorEnvelope?.error.code, code);
      assert.doesNotMatch(result.stdout + result.stderr, /@/);
    }
    assert.equal(fakeDrive.getRequests().length, 0);
  });

  it('shares Editor preview keys across transports, protects live writes and emits only private progress counts', async () => {
    const folderId = seedViewerRoot('editor-owner');
    const options = { homeDir: env.homeDir, driveEndpoint: fakeDrive.url, driveRetryScale: 0.001 };
    const stdin = JSON.stringify(editorInput);
    const lock = acquireWriterLock({ homeDir: env.homeDir, command: 'private-holder@example.com' });
    let planKey: string;
    try {
      const preview = await runCli(['--local', ...editorArgs, '--dry-run'], { ...options, stdin });
      const { stdoutJson } = assertJsonCliContract<ViewerResult>(preview, { expectExitCode: 0 });
      assert.ok(stdoutJson);
      planKey = stdoutJson.planKey;
      assert.deepEqual(stdoutJson.permissions, [{ folderId, status: 'would_grant' }]);
      assert.deepEqual(parseNdjsonLines(preview.stderr).map(e => [e.event, e.phase, e.completed]),
        [['folder_editor_progress', 'verifying', 0], ['folder_editor_progress', 'verifying', 1]]);
      const blocked = await runCli(['--local', ...editorArgs, '--yes'], {
        ...options, stdin: JSON.stringify({ ...editorInput, expectedPlanKey: planKey }),
      });
      assert.equal(assertJsonCliContract(blocked, { expectExitCode: 4 }).errorEnvelope?.error.code, 'WRITER_LOCK_HELD');
      assert.doesNotMatch(blocked.stderr, /private-holder|@/);
    } finally {
      lock.release();
    }
    const server = await env.startServer({ enableCompress: true });
    const liveInput = JSON.stringify({ ...editorInput, expectedPlanKey: planKey });
    try {
      const args = ['--server', server.url, ...editorArgs];
      const stale = await runCli([...args, '--yes'], {
        ...options, stdin: JSON.stringify({ ...editorInput, expectedPlanKey: '0'.repeat(64) }),
      });
      const { errorEnvelope } = assertJsonCliContract(stale, { expectExitCode: 4 });
      assert.equal(errorEnvelope?.error.code, 'PLAN_CHANGED');
      assert.match(errorEnvelope.error.hint ?? '', /--dry-run/);
      assert.equal(fakeDrive.getRequests({ method: 'POST' }).length, 0);
      const live = await runCli([...args, '--yes'], { ...options, stdin: liveInput });
      const { stdoutJson } = assertJsonCliContract<ViewerResult>(live, { expectExitCode: 0 });
      assert.equal(stdoutJson?.planKey, planKey);
      assert.deepEqual(stdoutJson.permissions, [{ folderId, status: 'granted' }]);
      assert.doesNotMatch(live.stdout + live.stderr, /@|editor-owner/);
      assert.equal(live.stderr.includes(folderId), false);
      assert.deepEqual(parseNdjsonLines(live.stderr).map(({ ts, elapsedMs, ...event }) => {
        assert.ok(Number.isSafeInteger(ts) && Number.isSafeInteger(elapsedMs));
        return event;
      }), ['verifying', 'granting'].flatMap(phase => [0, 1].map(completed => ({
        event: 'folder_editor_progress', phase, dryRun: false, completed, total: 1, failed: 0, idleMs: 0,
      }))));
      assert.equal(fakeDrive.getFile(folderId)?.permissions[0].role, 'writer');
    } finally {
      await server.close();
    }
    const retry = await runCli(['--local', ...editorArgs, '--yes', '--quiet'], { ...options, stdin: liveInput });
    const retried = assertJsonCliContract<ViewerResult>(retry, { expectExitCode: 0 });
    assert.deepEqual(retried.stdoutJson?.permissions, [{ folderId, status: 'existing' }]);
    assert.equal(retry.stderr, '');
    assert.equal(fakeDrive.getRequests({ method: 'POST', pathPrefix: `/drive/v3/files/${folderId}/permissions` }).length, 1);
  });

  it('returns an actionable Editor conflict without replacing the existing Viewer', async () => {
    const folderId = seedViewerRoot('editor-owner');
    fakeDrive.grantPermission('editor-owner', folderId, { type: 'user', role: 'reader', emailAddress: editorInput.serviceAccountEmail });
    const result = await runCli(['--local', ...editorArgs, '--dry-run', '--quiet'], {
      homeDir: env.homeDir, driveEndpoint: fakeDrive.url, stdin: JSON.stringify(editorInput),
    });
    const { errorEnvelope } = assertJsonCliContract(result, { expectExitCode: 4 });
    assert.equal(errorEnvelope?.error.code, 'ROLE_CONFLICT');
    assert.match(errorEnvelope.error.hint ?? '', /separate service account/);
    assert.equal(fakeDrive.getFile(folderId)?.permissions[0].role, 'reader');
    assert.doesNotMatch(result.stderr, /@|editor-owner|folder_editor_progress/);
  });

  for (const mode of ['http', 'local']) {
    for (const dryRun of [true, false]) {
      const flag = dryRun ? '--dry-run' : '--yes';
      it(`streams share grant-viewer ${flag} progress before Drive responds in ${mode} mode`, async () => {
        const folderId = seedViewerRoot();
        const server = mode === 'http' ? await env.startServer({ enableCompress: true }) : null;
        const transport = server ? ['--server', server.url] : ['--local'];
        const barrier = fakeDrive.addBarrier({
          method: dryRun ? 'GET' : 'POST',
          pathPrefix: `/drive/v3/files/${folderId}${dryRun ? '' : '/permissions'}`,
        });
        const proc = spawnCli([...transport, ...viewerArgs, '--json', flag], {
          homeDir: env.homeDir, stdin: 'pipe', driveEndpoint: fakeDrive.url, driveRetryScale: 0.001,
        });
        try {
          assert.ok(proc.stdin);
          proc.stdin.end(viewerInput);
          await fakeDrive.waitForBarrierHit(barrier, 15_000);
          const phase = dryRun ? 'verifying' : 'granting';
          const early = await proc.waitForOutput('stderr', `"phase":"${phase}"`, 5_000);
          assert.ok(parseNdjsonLines(early).some(e =>
            e.event === 'folder_viewer_progress' && e.phase === phase && e.completed === 0));
          assert.equal(proc.getStdout(), '');
          fakeDrive.releaseBarrier(barrier);

          const result = await proc.waitForExit();
          const { stdoutJson } = assertJsonCliContract<ViewerResult>(result, { expectExitCode: 0 });
          assert.equal(stdoutJson?.dryRun, dryRun);
          assert.deepEqual(stdoutJson?.permissions, [{ folderId, status: dryRun ? 'would_grant' : 'granted' }]);
          assert.doesNotMatch(result.stdout + result.stderr, /@|viewer-owner/);
          assert.equal(result.stderr.includes(folderId), false);
          const phases = dryRun ? ['verifying'] : ['verifying', 'granting'];
          const expected = phases.flatMap(phase => [0, 1].map(completed => ({
            event: 'folder_viewer_progress', phase, dryRun, completed, total: 1, failed: 0, idleMs: 0,
          })));
          assert.deepEqual(parseNdjsonLines(result.stderr).map(({ ts, elapsedMs, ...event }) => {
            assert.ok(Number.isSafeInteger(ts));
            assert.ok(typeof elapsedMs === 'number' && elapsedMs >= 0);
            return event;
          }), expected);
          const readers = fakeDrive.getFile(folderId)?.permissions.filter(p => p.role === 'reader');
          assert.deepEqual(readers?.map(p => p.emailAddress), dryRun ? [] : [viewerEmail]);
        } finally {
          fakeDrive.releaseBarrier(barrier);
          await proc.terminate();
          await server?.close();
        }
      });
    }
  }

  it('keeps share grant-viewer results and errors with --quiet and prints readable progress to pipes', async () => {
    const folderId = seedViewerRoot();
    const server = await env.startServer();
    const run = (...flags: string[]) => runCli(['--server', server.url, ...viewerArgs, ...flags], {
      homeDir: env.homeDir, stdin: viewerInput,
    });
    try {
      const quiet = await run('--json', '--dry-run', '--quiet');
      const { stdoutJson } = assertJsonCliContract<ViewerResult>(quiet, { expectExitCode: 0 });
      assert.deepEqual(stdoutJson?.permissions, [{ folderId, status: 'would_grant' }]);
      assert.equal(quiet.stderr, '');

      const fault = fakeDrive.addFault({
        method: 'POST', pathPrefix: `/drive/v3/files/${folderId}/permissions`, status: 403, reason: 'forbidden',
      });
      const denied = await run('--json', '--yes', '--quiet');
      const failure = assertJsonCliContract(denied, { expectExitCode: 5 });
      assert.equal(failure.errorEnvelope?.error.code, 'DRIVE_PERMISSION_DENIED');
      assert.equal(failure.stderrRecords.length, 1);
      assert.equal(denied.stdout, '');
      fakeDrive.removeFault(fault);

      const preview = await run('--dry-run');
      assert.equal(preview.exitCode, 0, preview.stderr);
      assert.equal(preview.stderr, 'Checking Drive folders: 0/1\nChecking Drive folders: 1/1\n');
      const live = await run('--yes');
      assert.equal(live.exitCode, 0, live.stderr);
      assert.equal(live.stderr, [
        'Checking Drive folders before granting: 0/1', 'Checking Drive folders before granting: 1/1',
        'Granting Viewer access: 0/1', 'Granting Viewer access: 1/1', '',
      ].join('\n'));
      assert.doesNotMatch(live.stdout + preview.stdout, /@/);
    } finally {
      fakeDrive.clearFaults();
      await server.close();
    }
  });

  it('ends share grant-viewer progress with PARTIAL_GRANT and the confirmed and failed permissions', async () => {
    const granted = seedViewerRoot('viewer-a');
    const denied = seedViewerRoot('viewer-b');
    const pathPrefix = `/drive/v3/files/${denied}/permissions`;
    const barrier = fakeDrive.addBarrier({ method: 'POST', pathPrefix });
    const fault = fakeDrive.addFault({ method: 'POST', pathPrefix, status: 403, reason: 'forbidden' });
    const proc = spawnCli(['--local', ...viewerArgs, '--yes', '--json'], {
      homeDir: env.homeDir, stdin: 'pipe', driveEndpoint: fakeDrive.url, driveRetryScale: 0.001,
    });
    try {
      assert.ok(proc.stdin);
      proc.stdin.end(viewerInput);
      await fakeDrive.waitForBarrierHit(barrier, 15_000);
      await proc.waitForOutput('stderr', /"phase":"granting".*"completed":1.*"heartbeat":true/, 15_000);
      fakeDrive.releaseBarrier(barrier);
      const result = await proc.waitForExit();
      const { errorEnvelope } = assertJsonCliContract(result, { expectExitCode: 5 });
      assert.equal(result.stdout, '');
      assert.doesNotMatch(result.stderr, /@|viewer-[ab]/);
      assert.equal(errorEnvelope?.error.code, 'PARTIAL_GRANT');
      assert.deepEqual(errorEnvelope?.error.details, { permissions: [
        { folderId: granted, status: 'granted' },
        { folderId: denied, status: 'failed', code: 'DRIVE_PERMISSION_DENIED' },
      ] });
      const progress = parseNdjsonLines(result.stderr).slice(0, -1);
      assert.ok(progress.every(e => e.event === 'folder_viewer_progress'));
      assert.equal(progress.at(-1)?.failed, 1);
      assert.equal(progress.at(-1)?.completed, 2);
    } finally {
      fakeDrive.releaseBarrier(barrier);
      fakeDrive.removeFault(fault);
      await proc.terminate();
    }
  });

  it('reports PLAN_CHANGED after verification without starting a grant', async () => {
    const folderId = seedViewerRoot();
    const server = await env.startServer();
    const barrier = fakeDrive.addBarrier({ method: 'GET', pathPrefix: `/drive/v3/files/${folderId}` });
    const proc = spawnCli(['--server', server.url, ...viewerArgs, '--yes', '--json'], {
      homeDir: env.homeDir, stdin: 'pipe',
    });
    try {
      assert.ok(proc.stdin);
      proc.stdin.end(viewerInput);
      await fakeDrive.waitForBarrierHit(barrier, 15_000);
      await proc.waitForOutput('stderr', '"phase":"verifying"');
      seedViewerRoot('viewer-new');
      fakeDrive.releaseBarrier(barrier);
      const result = await proc.waitForExit();
      const { errorEnvelope } = assertJsonCliContract(result, { expectExitCode: 4 });
      assert.equal(result.stdout, '');
      assert.equal(errorEnvelope?.error.code, 'PLAN_CHANGED');
      const progress = parseNdjsonLines(result.stderr).slice(0, -1);
      assert.ok(progress.every(e => e.event === 'folder_viewer_progress' && e.phase === 'verifying'));
      assert.equal(progress.at(-1)?.completed, 1);
      assert.equal(fakeDrive.getRequests({ method: 'POST' }).length, 0);
    } finally {
      fakeDrive.releaseBarrier(barrier);
      await proc.terminate();
      await server.close();
    }
  });

  it('validates share grant-viewer results in legacy JSON and NDJSON without repeating the POST', async () => {
    const folderId = seedViewerRoot();
    const app = env.createApp({ enableHttpLogger: false });
    const requests: (string | null)[] = [];
    const ndjson = 'application/x-ndjson; charset=utf-8';
    let reply: { body: string; contentType: string } | undefined;
    const server = createAdaptorServer({
      fetch(request) {
        if (request.method !== 'POST' || new URL(request.url).pathname !== FOLDER_VIEWERS_PATH) {
          return app.fetch(request);
        }
        requests.push(request.headers.get('accept'));
        if (reply) {
          return new Response(reply.body, { headers: { 'Content-Type': reply.contentType } });
        }
        request.headers.delete('accept');
        return app.fetch(request);
      },
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      assert.ok(address && typeof address !== 'string');
      const run = async (dryRun = false) => {
        const flag = dryRun ? '--dry-run' : '--yes';
        const result = await runCli(['--server', `http://127.0.0.1:${address.port}`, ...viewerArgs, flag, '--json'], {
          homeDir: env.homeDir, stdin: viewerInput,
        });
        assert.deepEqual(requests.splice(0), ['application/x-ndjson']);
        return result;
      };
      const legacy = await run();
      const { stdoutJson } = assertJsonCliContract<ViewerResult>(legacy, { expectExitCode: 0 });
      assert.ok(stdoutJson);
      assert.deepEqual(stdoutJson.permissions, [{ folderId, status: 'granted' }]);
      assert.equal(legacy.stderr, '');
      const expectInvalid = async (body: string, contentType = ndjson, dryRun = false) => {
        reply = { body, contentType };
        const result = await run(dryRun);
        const { errorEnvelope } = assertJsonCliContract(result, { expectExitCode: 5 });
        assert.equal(result.stdout, '');
        assert.doesNotMatch(result.stderr, /@/);
        assert.equal(errorEnvelope?.error.code, 'UPSTREAM_ERROR');
      };
      for (const [dryRun, result] of [
        [false, { ...stdoutJson, dryRun: true, permissions: [{ folderId, status: 'would_grant' }] }],
        [false, { ...stdoutJson, permissions: [{ folderId, status: 'would_grant' }] }],
        [true, { ...stdoutJson, dryRun: true }],
        [false, { ...stdoutJson, targets: [{ index: 0, folderIds: [folderId, 'missing'] }] }],
        [false, { ...stdoutJson, permissions: [{ folderId: 'unrelated', status: 'granted' }] }],
        [false, { ...stdoutJson, permissions: [...stdoutJson.permissions, ...stdoutJson.permissions] }],
        [false, { ...stdoutJson, planKey: 'abc' }],
        [false, { ...stdoutJson, planKey: 'A'.repeat(64) }],
      ] as const) {
        await expectInvalid(JSON.stringify(result), 'application/json', dryRun);
        await expectInvalid(JSON.stringify({ type: 'result', result }), ndjson, dryRun);
      }
      const success = JSON.stringify({ type: 'result', result: stdoutJson });
      const failure = JSON.stringify({ type: 'error', status: 409, code: 'PLAN_CHANGED', error: 'Selection changed.' });
      const start = {
        type: 'progress', phase: 'verifying', dryRun: false, completed: 0, total: 1, failed: 0, elapsedMs: 0, idleMs: 0,
      };
      const progress = JSON.stringify(start);
      for (const body of [
        '', progress, `${progress}\n{"type":`, `null\n${success}`, `{"type":"other"}\n${success}`,
        `{"type":"progress","phase":"${viewerEmail}"}\n${success}`,
        `${JSON.stringify({ ...start, completed: 2 })}\n${success}`,
        '{"type":"result","result":{"dryRun":false,"permissions":[{}]}}',
        '{"type":"error","code":"PLAN_CHANGED","error":"Missing status"}',
        `${success}\n${success}\n`, `${failure}\n${success}`, `${success}\n${progress}`, `${failure}\n${failure}`,
      ]) {
        await expectInvalid(body);
      }
      const withIdentifiers = { ...start, accountId: 'viewer-owner', folderId, serviceAccountEmail: viewerEmail };
      reply = { body: `\n${JSON.stringify(withIdentifiers)}\r\n${success}`, contentType: ndjson };
      const result = await run();
      const streamed = assertJsonCliContract(result, { expectExitCode: 0 });
      assert.deepEqual(streamed.stdoutJson, stdoutJson);
      assert.equal(streamed.stderrRecords.length, 1);
      assert.doesNotMatch(result.stderr, /@|viewer-owner/);
      assert.equal(result.stderr.includes(folderId), false);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('finishes partial Viewer TTY lines on errors and decodes a split UTF-8 terminal frame at EOF', async () => {
    const stderr = Object.assign(new PassThrough(), { isTTY: true, columns: 60 });
    const ctx = { flags: createDefaultGlobalFlags(), stderr: stderr as unknown as NodeJS.WriteStream };
    const start = {
      type: 'progress', dryRun: false, phase: 'verifying', completed: 0, total: 3, failed: 0, elapsedMs: 0, idleMs: 0,
    };
    const grant = { ...start, phase: 'granting' };
    const frames = [
      start, { ...start, completed: 1 }, { ...start, completed: 3 }, grant,
      { ...grant, completed: 1, failed: 1 },
      { ...grant, completed: 1, failed: 1, heartbeat: true, idleMs: 5500, elapsedMs: 5600 },
      { type: 'error', status: 502, code: 'PARTIAL_GRANT', error: 'Drive 拒绝' },
    ];
    const bytes = Buffer.from(frames.map(frame => JSON.stringify(frame)).join('\n'));
    const split = bytes.indexOf('拒') + 1;
    const headers = { 'Content-Type': 'application/x-ndjson' };
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 15));
        controller.enqueue(bytes.subarray(15, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      },
    });
    await assert.rejects(readFolderViewerResponse(ctx, new Response(body, { headers }), false),
      (err: unknown) => err instanceof CliError && err.code === 'PARTIAL_GRANT' && err.message === 'Drive 拒绝');
    const waiting = 'Granting Viewer access: 1/3, 1 failed (waiting on Drive, 5s)';
    assert.equal(stderr.read().toString(), [
      '\rChecking Drive folders before granting: 0/3\x1b[K',
      '\rChecking Drive folders before granting: 3/3\x1b[K\n',
      '\rGranting Viewer access: 0/3\x1b[K',
      '\rGranting Viewer access: 1/3, 1 failed\x1b[K',
      `\r${waiting.slice(0, 59)}\x1b[K\n`,
    ].join(''));
    await assert.rejects(readFolderViewerResponse(ctx, new Response(null, { headers }), false),
      (err: unknown) => err instanceof CliError && err.code === 'UPSTREAM_ERROR' && err.exitCode === 5);
  });

  it('CLI_HELP_SCHEMA.commands has exact 1:1 parity with COMMAND_HANDLERS and valid --help --json output', async () => {
    const handlerNames = extractCommandHandlerKeysFromCliIndex().sort();
    const schemaNames = CLI_HELP_SCHEMA.commands.map((c) => c.name).sort();
    assert.ok(handlerNames.length > 0, `Failed to parse COMMAND_HANDLERS from ${REPO_ROOT_DIR}`);
    assert.deepEqual(schemaNames, handlerNames);

    const helpRes = await runCli(['--help', '--json'], { homeDir: env.homeDir });
    const helpCheck = assertJsonCliContract<{
      name: string;
      schemaVersion: number;
      commands: Array<{
        name: string;
        flags?: Array<{ name: string; description?: string }>;
        subcommands?: Array<{ name: string; notes?: string[]; flags?: Array<{ name: string; description?: string }> }>;
      }>;
      exitCodes: Array<{ code: number }>;
    }>(helpRes, { expectExitCode: 0 });
    assert.equal(helpCheck.stdoutJson?.name, 'tsubasa');
    assert.equal(helpCheck.stdoutJson?.schemaVersion, 1);
    assert.deepEqual(
      helpCheck.stdoutJson?.commands.map((c) => c.name).sort(),
      handlerNames
    );
    assert.deepEqual(
      helpCheck.stdoutJson?.exitCodes.map((e) => e.code),
      [0, 1, 2, 3, 4, 5, 6]
    );

    const scopedCmd = await runCli(['audit', '--help', '--json'], { homeDir: env.homeDir });
    const scopedCmdCheck = assertJsonCliContract<{
      scope: string;
      command: { name: string };
    }>(scopedCmd, { expectExitCode: 0 });
    assert.equal(scopedCmdCheck.stdoutJson?.scope, 'command');
    assert.equal(scopedCmdCheck.stdoutJson?.command.name, 'audit');

    const scopedSub = await runCli(['pool', 'delete', '--help', '--json'], { homeDir: env.homeDir });
    const scopedSubCheck = assertJsonCliContract<{
      scope: string;
      parent: string;
      command: { name: string; destructive?: boolean };
    }>(scopedSub, { expectExitCode: 0 });
    assert.equal(scopedSubCheck.stdoutJson?.scope, 'subcommand');
    assert.equal(scopedSubCheck.stdoutJson?.parent, 'pool');
    assert.equal(scopedSubCheck.stdoutJson?.command.name, 'delete');
    assert.equal(scopedSubCheck.stdoutJson?.command.destructive, true);

    const findSubFlags = (cmdName: string, subName: string): string[] => {
      const cmd = helpCheck.stdoutJson?.commands.find((c) => c.name === cmdName);
      assert.ok(cmd, `Missing command '${cmdName}' in --help --json`);
      const sub = cmd.subcommands?.find((s) => s.name === subName);
      assert.ok(sub, `Missing subcommand '${cmdName} ${subName}' in --help --json`);
      return (sub.flags ?? []).map((f) => f.name);
    };
    assert.ok(findSubFlags('trash', 'restore').includes('--stdin'));
    assert.ok(findSubFlags('outbox', 'drop').includes('--account'));
    assert.ok(findSubFlags('sync', 'delta').includes('--account'));
    assert.ok(findSubFlags('sync', 'cold').includes('--account'));
    const movePoolFlags = findSubFlags('account', 'move-pool');
    assert.ok(movePoolFlags.includes('--from-pool'));
    assert.ok(movePoolFlags.includes('--stdin'));
    const statHelp = helpCheck.stdoutJson?.commands.find((command) => command.name === 'stat');
    assert.ok(statHelp?.flags?.some((flag) => flag.name === '--drive-folders'));
    const copyHelp = helpCheck.stdoutJson?.commands.find((command) => command.name === 'cp');
    assert.ok(copyHelp);
    const copyFlags = (copyHelp.flags ?? []).map((flag) => flag.name);
    for (const flag of ['--to-pool', '--merge', '--conflict', '--detach', '--wait']) {
      assert.ok(copyFlags.includes(flag), `Missing cp flag ${flag}`);
    }
    const jobListHelp = helpCheck.stdoutJson?.commands.find((command) => command.name === 'job')
      ?.subcommands?.find((command) => command.name === 'list');
    assert.ok(jobListHelp);
    assert.match(JSON.stringify(jobListHelp), /cross_pool_copy/);
    const importDriveHelp = helpCheck.stdoutJson?.commands.find((command) => command.name === 'import')
      ?.subcommands?.find((command) => command.name === 'drive');
    assert.ok(importDriveHelp);
    assert.match((importDriveHelp.notes ?? []).join('\n'), /children land directly inside --dest/);
    assert.match((importDriveHelp.notes ?? []).join('\n'), /data\/source-tokens\/.*separate.*\.oauths\//);
    const importDriveFlags = findSubFlags('import', 'drive');
    assert.ok(importDriveFlags.includes('--wait'));
    assert.ok(importDriveFlags.includes('--clear-source-tokens'));
    const importTokensFlags = findSubFlags('import', 'tokens');
    assert.ok(importTokensFlags.includes('--key'));
    assert.ok(importTokensFlags.includes('--email'));
    assert.ok(importTokensFlags.includes('--client-id'));

    assert.ok(
      helpCheck.stdoutJson?.commands
        .find((c) => c.name === 'job')
        ?.subcommands?.some((s) => s.name === 'pause')
    );
    const jobResumeFlags = findSubFlags('job', 'resume');
    assert.equal(jobResumeFlags.includes('--progress-interval'), false);

    const downloadSchema = CLI_HELP_SCHEMA.commands.find((c) => c.name === 'download');
    assert.ok(downloadSchema);
    const downloadFlagNames = (downloadSchema.flags ?? []).map((f) => f.name);
    const downloadFlagAliases = (downloadSchema.flags ?? []).map((f) => f.alias).filter(Boolean);
    for (const flag of ['--output', '--recursive', '--zip', '--concurrency', '--keep-going']) {
      assert.ok(downloadFlagNames.includes(flag), `Missing download flag ${flag}`);
    }
    assert.ok(downloadFlagAliases.includes('-o'));
    assert.ok(downloadFlagAliases.includes('-r'));
    assert.equal(downloadFlagAliases.includes('-j'), false);
    assert.equal(downloadFlagNames.includes('--continue-on-error'), false);

    const uploadSchema = CLI_HELP_SCHEMA.commands.find((c) => c.name === 'upload');
    assert.ok(uploadSchema?.usage.includes('<local-path...|->'));
  });

  it('validates job pause contracts across dry-run, non-upload, inactive, missing, and bad args', async () => {
    const acc = seedAccount('acc_jp_1', SECRET_EMAIL, 1);
    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, total_items, total_bytes, transferred_bytes, metadata_json)
         VALUES ('jp_run', 'upload', 'running', 1, ?, 1, 1024, 256, ?),
                ('jp_fail', 'upload', 'failed', 1, ?, 1, 1024, 0, ?),
                ('jp_cancel', 'upload', 'cancelled', 1, ?, 1, 1024, 0, ?),
                ('jp_move', 'cross_pool_move', 'running', 1, ?, 1, 1024, 0, ?)`
      )
      .run(
        acc.accountId,
        JSON.stringify({ virtualPath: '/run.bin', driveSessionUri: 'https://example.test/run' }),
        acc.accountId,
        JSON.stringify({ virtualPath: '/fail.bin', driveSessionUri: 'https://example.test/fail' }),
        acc.accountId,
        JSON.stringify({ virtualPath: '/cancel.bin', driveSessionUri: 'https://example.test/cancel' }),
        acc.accountId,
        JSON.stringify({})
      );
    for (const [id, status] of [
      ['jp_run', 'running'],
      ['jp_fail', 'failed'],
      ['jp_cancel', 'cancelled'],
    ] as const) {
      env.sqlite
        .prepare(
          `INSERT INTO transfer_job_items (id, job_id, status, target_account_id, virtual_path, file_name, mime_type, size_bytes, transferred_bytes, drive_session_uri)
           VALUES (?, ?, ?, ?, ?, ?, 'application/octet-stream', 1024, 256, 'https://example.test/session')`
        )
        .run(`item_${id}`, id, status, acc.accountId, `/${id}.bin`, `${id}.bin`);
    }

    const server = await env.startServer();
    try {
      const dryRun = await runCli(
        ['--server', server.url, 'job', 'pause', 'jp_run', '--dry-run', '--json'],
        { homeDir: env.homeDir }
      );
      const dryCheck = assertJsonCliContract<{
        dryRun: boolean;
        action: string;
        jobId: string;
        kind: string;
        status: string;
      }>(dryRun, { expectExitCode: 0 });
      assert.deepEqual(dryCheck.stdoutJson, {
        dryRun: true,
        action: 'job pause',
        jobId: 'jp_run',
        kind: 'upload',
        status: 'running',
      });

      for (const [extra, inactiveIds] of [
        [['--dry-run'], ['jp_fail', 'jp_cancel']],
        [[], ['jp_fail']],
      ] as const) {
        const nonUpload = await runCli(
          ['--server', server.url, 'job', 'pause', 'jp_move', ...extra, '--json'],
          { homeDir: env.homeDir }
        );
        const nonUploadCheck = assertJsonCliContract(nonUpload, { expectExitCode: 4 });
        assert.equal(nonUploadCheck.errorEnvelope?.error.code, 'JOB_NOT_PAUSABLE');

        for (const inactiveId of inactiveIds) {
          const inactive = await runCli(
            ['--server', server.url, 'job', 'pause', inactiveId, ...extra, '--json'],
            { homeDir: env.homeDir }
          );
          const inactiveCheck = assertJsonCliContract(inactive, { expectExitCode: 4 });
          assert.equal(inactiveCheck.errorEnvelope?.error.code, 'JOB_NOT_ACTIVE');
        }
      }

      const missing = await runCli(
        ['--server', server.url, 'job', 'pause', 'jp_missing', '--json'],
        { homeDir: env.homeDir }
      );
      const missingCheck = assertJsonCliContract(missing, { expectExitCode: 6 });
      assert.equal(missingCheck.errorEnvelope?.error.code, 'NOT_FOUND');

      for (const badArgs of [
        ['job', 'pause', '--json'],
        ['job', 'pause', 'a', 'b', '--json'],
        ['job', 'pause', 'jp_run', '--bogus', '--json'],
      ]) {
        const bad = await runCli(['--server', server.url, ...badArgs], { homeDir: env.homeDir });
        const badCheck = assertJsonCliContract(bad, { expectExitCode: 2 });
        assert.equal(badCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
      }
    } finally {
      await server.close();
    }
  });

  it('validates download flag combinations and rejects --zip - on a TTY stdout', async () => {
    const usageCases: Array<{ args: string[]; match: RegExp }> = [
      { args: ['/a.bin', '--zip', '--verify-only'], match: /--zip.*--verify-only/i },
      { args: ['/a.bin', '--zip', '--concurrency', '2'], match: /--zip|--concurrency/i },
      { args: ['/a.bin', '--zip', '--keep-going'], match: /--zip.*--keep-going/i },
      { args: ['--stdin', './dir', '-o', './other'], match: /--stdin.*--output/i },
      { args: ['/a.bin', '--concurrency', '0'], match: /--concurrency/i },
      { args: ['/a.bin', '--concurrency', '9'], match: /--concurrency/i },
      { args: ['/a.bin', '--zip', '-o', '-'], match: /stdout|'-'.*--json/i },
    ];
    for (const tc of usageCases) {
      assert.throws(
        () => parseDownloadArgs(tc.args, true),
        (err: unknown) =>
          err instanceof CliError &&
          err.exitCode === EXIT_CODES.USAGE &&
          tc.match.test(err.message),
        tc.args.join(' ')
      );
    }

    const server = await env.startServer();
    try {
      const rootZipRes = await runCli(['--server', server.url, 'download', '/', '--zip', '--json'], {
        homeDir: env.homeDir,
      });
      const rootZipCheck = assertJsonCliContract(rootZipRes, { expectExitCode: 2 });
      assert.match(rootZipCheck.errorEnvelope?.error.message ?? '', /pool root/i);

      const ttyStdout = Object.assign(new PassThrough(), { isTTY: true }) as unknown as NodeJS.WriteStream;
      const stderr = new PassThrough() as unknown as NodeJS.WriteStream;
      const ctx: CliContext = {
        flags: createDefaultGlobalFlags(),
        transport: {
          mode: 'http',
          serverUrl: server.url,
          homeDir: env.homeDir,
          dbPath: env.dbPath,
          oauthsDir: path.join(env.homeDir, '.oauths'),
          dbFingerprint: 'test',
          request: () => {
            throw new Error('Must not call server when stdout is a TTY');
          },
          requestJson: () => {
            throw new Error('Must not call server when stdout is a TTY');
          },
          handleOAuthCallback: () => {
            throw new Error('Must not call server when stdout is a TTY');
          },
          backupDatabase: () => {
            throw new Error('Must not call server when stdout is a TTY');
          },
          close: async () => {},
        },
        stdout: ttyStdout,
        stderr,
        isTTY: true,
      };
      await assert.rejects(
        () => handleDownload(ctx, ['/a.bin', '--zip', '-o', '-']),
        (err: unknown) =>
          err instanceof CliError &&
          err.code === 'USAGE_ERROR' &&
          err.exitCode === EXIT_CODES.USAGE &&
          /terminal/i.test(err.message)
      );
    } finally {
      await server.close();
    }
  });

  it('Wave 2 regressions: upload resume guards, job metadata redaction, --format json --quiet, empty inline flags, pool selectors, and bounded int errors', async () => {
    const acc = seedAccount('acc_w2_1', SECRET_EMAIL, 1);
    const expectedRef = toAccountRef(SECRET_EMAIL);
    const expectedAccountRef = toAccountRef(acc.accountId);

    env.sqlite
      .prepare(
        `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
         VALUES (2, 'Archive', 'archive', 2, 'Tsubasa_Archive', 0)`
      )
      .run();

    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, hash, account_id, drive_file_id, is_trashed)
         VALUES ('f_w2_alpha', 1, '/alpha.txt', 'alpha.txt', 10, 'text/plain', 'h1', ?, 'drv_w2_alpha', 0)`
      )
      .run(acc.accountId);

    env.sqlite
      .prepare(
        `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id, metadata_json)
         VALUES ('job_stdin_up', 'upload', 'paused', 1, ?, ?),
                ('job_local_up', 'upload', 'paused', 1, ?, ?),
                ('job_meta_redact', 'cross_pool_move', 'completed', 1, ?, ?)`
      )
      .run(
        acc.accountId,
        JSON.stringify({ localPath: null, virtualPath: '/stdin.bin' }),
        acc.accountId,
        JSON.stringify({ localPath: path.join(env.homeDir, 'missing.bin'), virtualPath: '/local.bin' }),
        acc.accountId,
        JSON.stringify({
          accountId: SECRET_EMAIL,
          sourceAccountId: '',
          targetAccountId: SECRET_EMAIL,
          sourceEmail: SECRET_EMAIL,
        })
      );

    env.sqlite
      .prepare(
        `INSERT INTO transfer_job_items (id, job_id, status, source_account_id, target_account_id, virtual_path, file_name, size_bytes)
         VALUES ('jitem_1', 'job_meta_redact', 'completed', ?, '', '/moved.bin', 'moved.bin', 10)`
      )
      .run(SECRET_EMAIL);

    const server = await env.startServer();
    try {
      const stdinResume = await runCli(
        ['--server', server.url, 'job', 'resume', 'job_stdin_up', '--json'],
        { homeDir: env.homeDir }
      );
      const stdinCheck = assertJsonCliContract(stdinResume, { expectExitCode: 2 });
      assert.equal(stdinCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
      assert.match(stdinCheck.errorEnvelope?.error.message ?? '', /localPath|stdin/i);

      const detachResume = await runCli(
        ['--server', server.url, 'job', 'resume', 'job_local_up', '--detach', '--json'],
        { homeDir: env.homeDir }
      );
      const detachCheck = assertJsonCliContract(detachResume, { expectExitCode: 2 });
      assert.equal(detachCheck.errorEnvelope?.error.code, 'USAGE_ERROR');
      assert.match(detachCheck.errorEnvelope?.error.message ?? '', /--detach/);

      const statusRedacted = await runCli(
        ['--server', server.url, 'job', 'status', 'job_meta_redact', '--json'],
        { homeDir: env.homeDir }
      );
      const statusRedactedCheck = assertJsonCliContract<{
        job: {
          metadata: {
            accountId: string;
            accountRef: string;
            sourceAccountId: string;
            sourceAccountRef?: string;
            targetAccountId: string;
            targetAccountRef: string;
            sourceEmail: string;
          };
        };
        items: Array<{
          sourceAccountId: string;
          sourceAccountRef: string;
          targetAccountId: string;
          targetAccountRef?: string;
        }>;
      }>(statusRedacted, { expectExitCode: 0 });
      assert.equal(statusRedacted.stdout.includes(SECRET_EMAIL), false);
      const redMeta = statusRedactedCheck.stdoutJson?.job.metadata;
      assert.ok(redMeta);
      assert.equal(redMeta.accountRef, expectedRef);
      assert.equal(redMeta.targetAccountRef, expectedRef);
      assert.equal(redMeta.sourceAccountId, '');
      assert.equal(redMeta.sourceAccountRef, undefined);
      assert.equal(redMeta.sourceEmail.includes(SECRET_EMAIL), false);
      const redItem = statusRedactedCheck.stdoutJson?.items[0];
      assert.ok(redItem);
      assert.equal(redItem.sourceAccountRef, expectedRef);
      assert.equal(redItem.targetAccountRef, undefined);

      const statusShown = await runCli(
        ['--server', server.url, 'job', 'status', 'job_meta_redact', '--json', '--show-emails'],
        { homeDir: env.homeDir }
      );
      const statusShownCheck = assertJsonCliContract<{
        job: { metadata: { accountId: string; accountRef: string } };
      }>(statusShown, { expectExitCode: 0 });
      assert.equal(statusShownCheck.stdoutJson?.job.metadata.accountRef, expectedRef);
      assert.equal(statusShownCheck.stdoutJson?.job.metadata.accountId, SECRET_EMAIL);

      for (const cmdArgs of [
        ['ls', '--format', 'json', '--quiet'],
        ['find', 'alpha', '--format', 'json', '--quiet'],
      ]) {
        const res = await runCli(['--server', server.url, ...cmdArgs], { homeDir: env.homeDir });
        assert.equal(res.exitCode, 0, `${cmdArgs.join(' ')}: ${res.stderr}`);
        assert.equal(res.stdout.includes(SECRET_EMAIL), false);
        const parsed = JSON.parse(res.stdout) as { items: Array<{ name: string; accountRef?: string }> };
        assert.ok(Array.isArray(parsed.items));
        assert.equal(parsed.items.length, 1);
        assert.equal(parsed.items[0].name, 'alpha.txt');
        assert.equal(parsed.items[0].accountRef, expectedAccountRef);
      }

      for (const cmdArgs of [
        ['audit', '--remote', '--account=', '--json'],
        ['pool', 'rebalance', '--account=', '--json'],
        ['export', '--account=', '--json'],
        ['export', '--path=', '--json'],
        ['job', 'list', '--kind=', '--json'],
        ['job', 'list', '--status=', '--json'],
        ['job', 'status', 'job_meta_redact', '--status=', '--json'],
      ]) {
        const res = await runCli(['--server', server.url, ...cmdArgs], { homeDir: env.homeDir });
        const check = assertJsonCliContract(res, { expectExitCode: 2 });
        assert.equal(
          check.errorEnvelope?.error.code,
          'USAGE_ERROR',
          `${cmdArgs.join(' ')}: expected USAGE_ERROR`
        );
      }

      const statusPool = await runCli(
        ['--server', server.url, '--pool', 'archive', 'status', '--json'],
        { homeDir: env.homeDir }
      );
      const statusPoolCheck = assertJsonCliContract<{ pools: Array<{ slug: string }> }>(
        statusPool,
        { expectExitCode: 0 }
      );
      assert.deepEqual(
        statusPoolCheck.stdoutJson?.pools.map((p) => p.slug),
        ['archive']
      );

      const reorderDry = await runCli(
        ['--server', server.url, 'pool', 'reorder', 'archive', 'pool-1', '--dry-run', '--json'],
        { homeDir: env.homeDir }
      );
      const reorderCheck = assertJsonCliContract<{
        dryRun: boolean;
        order: Array<{ slug: string; sortOrder: number }>;
      }>(reorderDry, { expectExitCode: 0 });
      assert.equal(reorderCheck.stdoutJson?.dryRun, true);
      assert.deepEqual(
        reorderCheck.stdoutJson?.order.map((p) => ({ slug: p.slug, sortOrder: p.sortOrder })),
        [
          { slug: 'archive', sortOrder: 1 },
          { slug: 'pool-1', sortOrder: 2 },
        ]
      );

      const summaryOnly = await runCli(
        ['--server', server.url, 'job', 'status', 'job_meta_redact', '--items-limit=0', '--json'],
        { homeDir: env.homeDir }
      );
      const summaryCheck = assertJsonCliContract<{
        items: unknown[];
        itemSummary: Record<string, number>;
      }>(summaryOnly, { expectExitCode: 0 });
      assert.deepEqual(summaryCheck.stdoutJson?.items, []);
      assert.ok(summaryCheck.stdoutJson?.itemSummary);

      const badItemsLimit = await runCli(
        ['--server', server.url, 'job', 'status', 'job_meta_redact', '--items-limit=-1', '--json'],
        { homeDir: env.homeDir }
      );
      const limitCheck = assertJsonCliContract(badItemsLimit, { expectExitCode: 2 });
      assert.equal(limitCheck.errorEnvelope?.error.code, 'VALIDATION_ERROR');
      assert.match(limitCheck.errorEnvelope?.error.message ?? '', /--items-limit/);

      const badItemsOffset = await runCli(
        ['--server', server.url, 'job', 'status', 'job_meta_redact', '--items-offset=-1', '--json'],
        { homeDir: env.homeDir }
      );
      const offsetCheck = assertJsonCliContract(badItemsOffset, { expectExitCode: 2 });
      assert.equal(offsetCheck.errorEnvelope?.error.code, 'VALIDATION_ERROR');
      assert.match(offsetCheck.errorEnvelope?.error.message ?? '', /--items-offset/);
    } finally {
      await server.close();
    }
  });
});

describe('CLI formatBytes unit promotion', () => {
  const GIB = 1024 ** 3;
  const PIB = 1024 ** 5;

  it('promotes values past 1024 rounding boundaries across KiB to PiB', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(Number.NaN), '0 B');
    assert.equal(formatBytes(-0.2), '0 B');
    assert.equal(formatBytes(1023), '1023 B');
    assert.equal(formatBytes(1023.6), '1.0 KiB');
    assert.equal(formatBytes(1023.96 * GIB), '1.0 TiB');
    assert.equal(formatBytes(5141.8 * GIB), '5.0 TiB');
    assert.equal(formatBytes(PIB), '1.0 PiB');
    assert.equal(formatBytes(-1023.96 * GIB), '-1.0 TiB');
  });
});
