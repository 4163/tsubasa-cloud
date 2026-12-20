import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, before, beforeEach, describe, it } from 'node:test';
import ts from 'typescript';
import {
  createDefaultGlobalFlags,
  emitSuccess,
  throwHttpError,
  type CliContext,
} from '../../src/cli/context.js';
import {
  buildCliErrorFromHttpResponse,
  CliError,
  defaultErrorCodeForHttpStatus,
  EXIT_CODES,
} from '../../src/cli/lib/errors.js';
import { resolveContainedEntryPath } from '../../src/cli/lib/extensions.js';
import { CLI_HELP_SCHEMA } from '../../src/cli/lib/helpSchema.js';
import { toAccountRef } from '../../src/cli/lib/redact.js';
import { parseRemoteSelector } from '../../src/cli/lib/selectors.js';
import {
  assertJsonCliContract,
  parseNdjsonLines,
  REPO_ROOT_DIR,
  runCli,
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

function getUnusedLoopbackUrl(): Promise<string> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      const { port } = addr;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(`http://127.0.0.1:${port}`);
      });
    });
    srv.on('error', reject);
  });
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

    env.sqlite
      .prepare(
        `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, drive_file_id, payload_json, status, attempts, last_error)
         VALUES ('ob_1', ?, 1, 'file_trash', 'drv_active', '{}', 'dead', 5, ?)`
      )
      .run(acc.accountId, `Failed for ${SECRET_EMAIL}`);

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

      // Default export scrubs raw emails everywhere.
      assert.equal(httpJsonRes.stdout.includes(SECRET_EMAIL), false);
      assert.equal(localJsonRes.stdout.includes(SECRET_EMAIL), false);

      // --show-emails exposes the raw email.
      const showEmailsRes = await runCli(
        ['--server', server.url, '--show-emails', 'export', '--entity', 'accounts', '--format', 'json'],
        { homeDir: env.homeDir }
      );
      assert.equal(showEmailsRes.exitCode, 0, showEmailsRes.stderr);
      assert.ok(showEmailsRes.stdout.includes(SECRET_EMAIL));

      // JSONL parity across HTTP and --local.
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
      const httpLines = parseNdjsonLines<Record<string, unknown>>(httpJsonlRes.stdout);
      const localLines = parseNdjsonLines<Record<string, unknown>>(localJsonlRes.stdout);
      assert.equal(httpLines.length, localLines.length);
      assert.equal(httpJsonlRes.stdout.includes(SECRET_EMAIL), false);

      // --fields preserves _type on JSONL and null-fills missing keys.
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

      // RFC 4180 CSV escaping for commas and double quotes.
      const csvRes = await runCli(
        [
          '--server',
          server.url,
          'export',
          '--entity',
          'files',
          '--format',
          'csv',
          '--fields',
          'virtualPath,name,sizeBytes',
        ],
        { homeDir: env.homeDir }
      );
      assert.equal(csvRes.exitCode, 0, csvRes.stderr);
      const csvLines = csvRes.stdout.trim().split(/\r?\n/);
      assert.equal(csvLines[0], 'virtualPath,name,sizeBytes');
      assert.equal(
        csvLines[1],
        `"/Docs/quote, ""comma"".txt","quote, ""comma"".txt",128`
      );

      // --trashed exclude / include / only.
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

    // Empty pool for `pool delete`, plus Share Pool for `share clear`.
    env.sqlite
      .prepare(
        `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
         VALUES (2, 'Empty Pool', 'empty-pool', 1, 'Tsubasa_Empty', 0),
                (1000000, 'Share Pool', 'share', 1000000, 'Tsubasa_Share', 1)`
      )
      .run();

    // Active file for `rm --permanent`.
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, is_trashed)
         VALUES ('f_perm', 1, '/perm-target.txt', 'perm-target.txt', 9, 'text/plain', ?, ?, 0)`
      )
      .run(accKeep.accountId, permDriveFile.id);

    // Trashed file for `trash purge`.
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, is_trashed, trashed_at)
         VALUES ('f_trash', 1, '/trash-target.txt', 'trash-target.txt', 8, 'text/plain', ?, ?, 1, unixepoch())`
      )
      .run(accKeep.accountId, trashedDriveFile.id);

    // Dead outbox row for `outbox drop`.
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
        // 1. Without --yes in non-TTY -> exit 2 CONFIRMATION_REQUIRED.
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

        // 2. With --dry-run (no --yes) -> exit 0, dryRun === true.
        const dryRun = await runCli(
          ['--server', server.url, '--json', '--dry-run', ...tc.baseArgs],
          { homeDir: env.homeDir, stdin: 'ignore' }
        );
        const dryCheck = assertJsonCliContract<{ dryRun?: boolean }>(dryRun, { expectExitCode: 0 });
        assert.equal(dryCheck.stdoutJson?.dryRun, true, `${tc.label}: expected dryRun: true`);

        // 3. With --yes -> exit 0, executes.
        const confirmed = await runCli(
          ['--server', server.url, '--json', '--yes', ...tc.baseArgs],
          { homeDir: env.homeDir, stdin: 'ignore' }
        );
        assertJsonCliContract(confirmed, { expectExitCode: 0 });
      }

      // Verify all mutations actually committed in SQLite.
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
    // 1. Unit parity check across defaultErrorCodeForHttpStatus, buildCliErrorFromHttpResponse, and throwHttpError.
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

      await assert.rejects(
        () =>
          throwHttpError(
            new Response(JSON.stringify({ error: `HTTP ${entry.status}` }), { status: entry.status })
          ),
        (thrown: unknown) =>
          thrown instanceof CliError &&
          thrown.code === entry.code &&
          thrown.exitCode === entry.exitCode
      );
    }

    // 2. Live CLI subprocess exit-code 0..6 matrix (including stub HTTP 429/507/502/503/504/500).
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
        { status: 507, expectedCode: 'INSUFFICIENT_STORAGE', expectedExit: 3 },
        { status: 502, expectedCode: 'UPSTREAM_ERROR', expectedExit: 5 },
        { status: 503, expectedCode: 'UPSTREAM_ERROR', expectedExit: 5 },
        { status: 504, expectedCode: 'UPSTREAM_ERROR', expectedExit: 5 },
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

    // Complete 0..6 matrix against real Tsubasa server: 0 (ok), 2 (usage), 4 (Share Pool conflict), 5 (unreachable), 6 (not found).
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

      const deadUrl = await getUnusedLoopbackUrl();
      const exit5 = await runCli(['--server', deadUrl, 'status', '--json'], { homeDir: env.homeDir });
      const check5 = assertJsonCliContract(exit5, { expectExitCode: 5 });
      assert.equal(check5.errorEnvelope?.error.code, 'SERVER_UNREACHABLE');

      const exit6 = await runCli(['--server', server.url, 'stat', '/missing-file.bin', '--json'], { homeDir: env.homeDir });
      assertJsonCliContract(exit6, { expectExitCode: 6 });
    } finally {
      await server.close();
    }
  });

  it('Bug #16: redacts raw emails across stdout, stderr, human text, error envelopes, outbox drop warnings, and keeps auth add stderr clean', async () => {
    // 1. Direct emitSuccess humanText redaction check.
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

    // 2. Live CLI redaction across account list, outbox list, error output, and outbox drop warning.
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

      // Error message containing raw email must scrub it in both human and JSON modes.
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

      // Bug #16: `auth add <cred.json> --no-browser` under --json and --quiet must not emit plain-text stderr.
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

      const authQuietRes = await runCli(
        ['--server', server.url, 'auth', 'add', credPath, '--no-browser', '--quiet'],
        { homeDir: env.homeDir }
      );
      assert.equal(authQuietRes.exitCode, 0, authQuietRes.stderr);
      assert.equal(authQuietRes.stderr, '');
    } finally {
      await server.close();
    }

    // 3. Bug #16: `outbox drop` warning containing raw email scrubs it in human mode and stays silent under --quiet.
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

    const dummyExtDir = path.join(env.homeDir, 'extensions', 'win-check');
    const driveRel = resolveContainedEntryPath(dummyExtDir, 'C:foo.js');
    assert.equal(driveRel.ok, false);
    const driveAbs = resolveContainedEntryPath(dummyExtDir, 'C:\\foo.js');
    assert.equal(driveAbs.ok, false);

    // Live CLI check: `archive:/missing.txt` resolves as remote pool selector -> POOL_NOT_FOUND (exit 6).
    const remoteRes = await runCli(['--local', 'stat', 'archive:/missing.txt', '--json'], {
      homeDir: env.homeDir,
    });
    const remoteCheck = assertJsonCliContract(remoteRes, { expectExitCode: 6 });
    assert.equal(remoteCheck.errorEnvelope?.error.code, 'POOL_NOT_FOUND');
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
      commands: Array<{ name: string }>;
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

    const fullHelp = await runCli(['--help', '--json'], { homeDir: env.homeDir });
    const fullHelpCheck = assertJsonCliContract<{
      commands: Array<{
        name: string;
        subcommands?: Array<{ name: string; flags?: Array<{ name: string }> }>;
      }>;
    }>(fullHelp, { expectExitCode: 0 });
    const findSubFlags = (cmdName: string, subName: string): string[] => {
      const cmd = fullHelpCheck.stdoutJson?.commands.find((c) => c.name === cmdName);
      assert.ok(cmd, `Missing command '${cmdName}' in --help --json`);
      const sub = cmd.subcommands?.find((s) => s.name === subName);
      assert.ok(sub, `Missing subcommand '${cmdName} ${subName}' in --help --json`);
      return (sub.flags ?? []).map((f) => f.name);
    };
    assert.ok(findSubFlags('trash', 'restore').includes('--stdin'));
    assert.ok(findSubFlags('outbox', 'drop').includes('--account'));
    assert.ok(findSubFlags('sync', 'delta').includes('--account'));
    assert.ok(findSubFlags('sync', 'cold').includes('--account'));
    const importDriveFlags = findSubFlags('import', 'drive');
    assert.ok(importDriveFlags.includes('--wait'));
    assert.ok(importDriveFlags.includes('--clear-source-tokens'));
    const importTokensFlags = findSubFlags('import', 'tokens');
    assert.ok(importTokensFlags.includes('--key'));
    assert.ok(importTokensFlags.includes('--email'));
    assert.ok(importTokensFlags.includes('--client-id'));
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

      const badItemsLimit = await runCli(
        ['--server', server.url, 'job', 'status', 'job_meta_redact', '--items-limit=0', '--json'],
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
