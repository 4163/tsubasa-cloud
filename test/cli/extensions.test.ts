import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  loadExtension,
  probePythonInterpreter,
  resolveContainedEntryPath,
  runExtension,
  validateExtensionName,
} from '../../src/cli/lib/extensions.js';
import { CliError, EXIT_CODES } from '../../src/cli/lib/errors.js';
import { acquireWriterLock } from '../../src/server/lock.js';
import { isProcessAlive } from '../../src/server/processProbe.js';
import { toAccountRef } from '../../src/shared/redact.js';
import {
  COMPILED_CLI_PATH,
  SOURCE_CLI_PATH,
  assertJsonCliContract,
  runCli,
  spawnCli,
  withCliTimeout,
} from '../helpers/cliTestRunner.js';
import {
  createServerTestEnv,
  createTempHomeDir,
  removeTempDir,
  type ServerTestEnv,
} from '../helpers/serverTestEnv.js';

function asRecord(value: unknown, label: string): Record<string, unknown> {
  assert.equal(typeof value, 'object', `${label} should be an object`);
  assert.notEqual(value, null, `${label} should not be null`);
  assert.equal(Array.isArray(value), false, `${label} should not be an array`);
  return value as Record<string, unknown>;
}

function writeExtensionFixture(
  homeDir: string,
  dirName: string,
  manifest: Record<string, unknown>,
  entryContent?: { relativePath: string; content: string; mode?: number },
): string {
  const extDir = path.join(homeDir, 'extensions', dirName);
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (entryContent) {
    const entryFull = path.join(extDir, entryContent.relativePath);
    fs.mkdirSync(path.dirname(entryFull), { recursive: true });
    fs.writeFileSync(entryFull, entryContent.content, 'utf8');
    if (entryContent.mode !== undefined && process.platform !== 'win32') {
      fs.chmodSync(entryFull, entryContent.mode);
    }
  }
  return extDir;
}

function tryCreateFileSymlink(target: string, linkPath: string): boolean {
  try {
    fs.symlinkSync(target, linkPath, 'file');
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function stopSignalExtension(pidFile: string, waitForClose: () => Promise<unknown>): Promise<void> {
  try {
    try {
      fs.writeFileSync(`${pidFile}.stop`, '');
    } finally {
      await waitForClose();
    }
  } finally {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && isProcessAlive(pid)) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(isProcessAlive(pid), false, `Extension ${pid} did not stop`);
    }
  }
}

function emptyPathEnvOverrides(): Record<string, string | undefined> {
  const overrides: Record<string, string | undefined> = {};
  for (const key of Object.keys(process.env)) {
    if (key.toLowerCase() === 'path') {
      overrides[key] = undefined;
    }
  }
  overrides.PATH = '';
  return overrides;
}

describe('CLI extensions isolation, validation, and subprocess runner (S4-3)', () => {
  const tempDirs: string[] = [];
  let serverEnv: ServerTestEnv | null = null;

  function allocTempDir(prefix: string): string {
    const dir = createTempHomeDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  async function startCallbackServer() {
    serverEnv ??= await createServerTestEnv();
    serverEnv.reset();
    const server = await serverEnv.startServer();
    return { server, homeDir: serverEnv.homeDir, sqlite: serverEnv.sqlite };
  }

  after(async () => {
    if (serverEnv) {
      await serverEnv.cleanup();
      serverEnv = null;
    }
    for (const dir of tempDirs) {
      await removeTempDir(dir);
    }
  });

  it('runs node extension with writer.lock held and no tsubasa.db, forwarding verbatim argv and local env contract', async () => {
    const homeDir = allocTempDir('tsubasa-ext-zerodb-');
    writeExtensionFixture(
      homeDir,
      'echo-ext',
      {
        name: 'echo-ext',
        description: 'Prints argv and TSUBASA_* env',
        entry: 'main.mjs',
        runtime: 'node',
        minSchemaVersion: 1,
      },
      {
        relativePath: 'main.mjs',
        content: [
          'const payload = {',
          '  argv: process.argv.slice(2),',
          '  env: {',
          '    TSUBASA_CLI_BIN: process.env.TSUBASA_CLI_BIN ?? null,',
          '    TSUBASA_SCHEMA_VERSION: process.env.TSUBASA_SCHEMA_VERSION ?? null,',
          '    TSUBASA_TRANSPORT: process.env.TSUBASA_TRANSPORT ?? null,',
          '    TSUBASA_HOME: process.env.TSUBASA_HOME ?? null,',
          '    TSUBASA_POOL: process.env.TSUBASA_POOL ?? null,',
          '    TSUBASA_API_URL: process.env.TSUBASA_API_URL ?? null,',
          '    hasApiUrl: Object.prototype.hasOwnProperty.call(process.env, "TSUBASA_API_URL"),',
          '  },',
          '};',
          'process.stdout.write(JSON.stringify(payload));',
        ].join('\n'),
      },
    );

    const dbPath = path.join(homeDir, 'data', 'tsubasa.db');
    const lockHandle = acquireWriterLock({
      homeDir,
      command: 'ext-zero-lock-proof',
      cwd: homeDir,
    });

    try {
      assert.equal(fs.existsSync(dbPath), false);
      assert.equal(fs.existsSync(lockHandle.lockPath), true);

      const listRes = await runCli(['ext', 'list', '--json'], { homeDir });
      const { stdoutJson: listDoc } = assertJsonCliContract(listRes, { expectExitCode: 0 });
      const listRecord = asRecord(listDoc, 'ext list output');
      const listed = listRecord.extensions as Array<Record<string, unknown>>;
      assert.equal(listed.length, 1);
      assert.equal(listed[0]?.name, 'echo-ext');
      assert.equal(fs.existsSync(dbPath), false, 'ext list must not create tsubasa.db');

      const dryRunRes = await runCli(
        ['--dry-run', '--json', '--pool', 'my-pool', 'ext', 'echo-ext', '--flag', '--json', '--help'],
        { homeDir },
      );
      const { stdoutJson: dryDoc } = assertJsonCliContract(dryRunRes, { expectExitCode: 0 });
      const dryRecord = asRecord(dryDoc, 'ext dry-run output');
      assert.equal(dryRecord.dryRun, true);
      assert.deepEqual(dryRecord.args, ['--flag', '--json', '--help']);
      const dryEnv = asRecord(dryRecord.env, 'dry-run env');
      assert.equal(dryEnv.TSUBASA_TRANSPORT, 'local');
      assert.equal(dryEnv.TSUBASA_API_URL, null);
      assert.equal(dryEnv.TSUBASA_POOL, 'my-pool');
      assert.equal(fs.existsSync(dbPath), false, 'ext --dry-run must not create tsubasa.db');

      const res = await runCli(
        [
          '--pool',
          'my-pool',
          'ext',
          'echo-ext',
          '--flag',
          '--json',
          '--help',
          '--local',
          '--server',
          'http://ignored.invalid',
        ],
        { homeDir },
      );
      assert.equal(res.exitCode, 0, `stderr: ${res.stderr}`);
      assert.equal(fs.existsSync(dbPath), false, 'tsubasa ext must never create tsubasa.db');
      assert.equal(fs.existsSync(lockHandle.lockPath), true, 'writer.lock must remain untouched');

      const parsed = asRecord(JSON.parse(res.stdout), 'echo-ext stdout');
      assert.deepEqual(parsed.argv, [
        '--flag',
        '--json',
        '--help',
        '--local',
        '--server',
        'http://ignored.invalid',
      ]);
      const env = asRecord(parsed.env, 'echo-ext env');
      assert.equal(env.TSUBASA_CLI_BIN, COMPILED_CLI_PATH);
      assert.equal(env.TSUBASA_SCHEMA_VERSION, '1');
      assert.equal(env.TSUBASA_TRANSPORT, 'local');
      assert.equal(env.TSUBASA_HOME, path.resolve(homeDir));
      assert.equal(env.TSUBASA_POOL, 'my-pool');
      assert.equal(env.TSUBASA_API_URL, null);
      assert.equal(env.hasApiUrl, false);
    } finally {
      lockHandle.release();
    }
  });

  it('rejects reserved list name, path escapes, symlinks, dangling symlinks, missing entries, directory entries, and future schema versions', async () => {
    const homeDir = allocTempDir('tsubasa-ext-invalid-');
    const outsideDir = allocTempDir('tsubasa-ext-outside-');
    const outsideExistingFile = path.join(outsideDir, 'outside.mjs');
    fs.writeFileSync(outsideExistingFile, 'console.log("escaped");\n', 'utf8');
    const outsideMissingFile = path.join(outsideDir, 'dangling-target.mjs');

    writeExtensionFixture(
      homeDir,
      'good-node',
      {
        name: 'good-node',
        description: 'Valid node fixture',
        entry: 'index.mjs',
        runtime: 'node',
      },
      { relativePath: 'index.mjs', content: 'process.stdout.write("ok");\n' },
    );

    writeExtensionFixture(homeDir, 'escape-rel', {
      name: 'escape-rel',
      description: 'Relative path escape',
      entry: '../outside.mjs',
      runtime: 'node',
    });

    const extSymlinkDir = writeExtensionFixture(homeDir, 'escape-symlink', {
      name: 'escape-symlink',
      description: 'External symlink escape',
      entry: 'link.mjs',
      runtime: 'node',
    });
    const createdFileSymlink = tryCreateFileSymlink(
      outsideExistingFile,
      path.join(extSymlinkDir, 'link.mjs'),
    );
    if (!createdFileSymlink) {
      fs.symlinkSync(outsideDir, path.join(extSymlinkDir, 'linked'), 'junction');
      fs.writeFileSync(
        path.join(extSymlinkDir, 'manifest.json'),
        JSON.stringify({
          name: 'escape-symlink',
          description: 'External symlink escape via junction',
          entry: 'linked/outside.mjs',
          runtime: 'node',
        }),
        'utf8',
      );
    }

    const danglingDir = writeExtensionFixture(homeDir, 'dangling-symlink', {
      name: 'dangling-symlink',
      description: 'Dangling external symlink',
      entry: 'dangling.mjs',
      runtime: 'node',
    });
    const createdDanglingFileSymlink = tryCreateFileSymlink(
      outsideMissingFile,
      path.join(danglingDir, 'dangling.mjs'),
    );
    if (!createdDanglingFileSymlink) {
      fs.symlinkSync(outsideDir, path.join(danglingDir, 'linked'), 'junction');
      fs.writeFileSync(
        path.join(danglingDir, 'manifest.json'),
        JSON.stringify({
          name: 'dangling-symlink',
          description: 'Dangling target through external junction',
          entry: 'linked/dangling-target.mjs',
          runtime: 'node',
        }),
        'utf8',
      );
    }

    writeExtensionFixture(
      homeDir,
      'list',
      {
        name: 'list',
        description: 'Collides with built-in list subcommand',
        entry: 'index.mjs',
        runtime: 'node',
      },
      { relativePath: 'index.mjs', content: 'process.stdout.write("should never run");\n' },
    );

    writeExtensionFixture(homeDir, 'missing-entry', {
      name: 'missing-entry',
      description: 'Entry file missing on disk',
      entry: 'missing.mjs',
      runtime: 'node',
    });

    const dirEntryExt = writeExtensionFixture(homeDir, 'dir-entry', {
      name: 'dir-entry',
      description: 'Entry points to a directory',
      entry: 'subdir',
      runtime: 'node',
    });
    fs.mkdirSync(path.join(dirEntryExt, 'subdir'), { recursive: true });

    writeExtensionFixture(
      homeDir,
      'future-schema',
      {
        name: 'future-schema',
        description: 'Requires unsupported schema version',
        entry: 'index.mjs',
        runtime: 'node',
        minSchemaVersion: 99,
      },
      { relativePath: 'index.mjs', content: 'process.stdout.write("future");\n' },
    );

    assert.equal(validateExtensionName('list').ok, false);
    assert.throws(
      () => loadExtension(homeDir, 'list'),
      (err: unknown) =>
        err instanceof CliError &&
        err.code === 'VALIDATION_ERROR' &&
        err.exitCode === EXIT_CODES.USAGE,
    );
    assert.equal(resolveContainedEntryPath(danglingDir, 'C:foo.js').ok, false);
    assert.equal(resolveContainedEntryPath(danglingDir, 'C:\\foo.js').ok, false);
    if (createdDanglingFileSymlink) {
      const danglingCheck = resolveContainedEntryPath(danglingDir, 'dangling.mjs');
      assert.equal(danglingCheck.ok, false);
    }

    const listRes = await runCli(['ext', 'list', '--json'], { homeDir });
    const { stdoutJson } = assertJsonCliContract(listRes, { expectExitCode: 0 });
    const listObj = asRecord(stdoutJson, 'ext list payload');
    const validExtensions = listObj.extensions as Array<Record<string, unknown>>;
    const invalidExtensions = listObj.invalid as Array<Record<string, unknown>>;

    assert.deepEqual(
      validExtensions.map((item) => item.name),
      ['good-node'],
    );

    const invalidByName = new Map<string, string>();
    for (const item of invalidExtensions) {
      invalidByName.set(String(item.dirName), String(item.error));
    }
    const expectedInvalid = [
      'dangling-symlink',
      'dir-entry',
      'escape-rel',
      'escape-symlink',
      'future-schema',
      'list',
      'missing-entry',
    ];
    assert.equal(invalidExtensions.length, expectedInvalid.length);
    for (const name of expectedInvalid) {
      assert.equal(
        invalidByName.has(name),
        true,
        `Expected "${name}" in invalid list; got ${JSON.stringify([...invalidByName.keys()])}`,
      );
    }
    assert.match(invalidByName.get('list') ?? '', /reserved/i);
    assert.match(invalidByName.get('dir-entry') ?? '', /regular file/i);
    assert.match(invalidByName.get('missing-entry') ?? '', /does not exist/i);
    assert.match(invalidByName.get('dangling-symlink') ?? '', /symlink/i);

    for (const invalidName of [
      'missing-entry',
      'dir-entry',
      'future-schema',
    ]) {
      const runRes = await runCli(['--json', 'ext', invalidName], { homeDir });
      const { errorEnvelope } = assertJsonCliContract(runRes, { expectExitCode: EXIT_CODES.USAGE });
      assert.equal(errorEnvelope?.error.code, 'VALIDATION_ERROR', `for ${invalidName}`);
    }

    const notFoundRes = await runCli(['--json', 'ext', 'no-such-ext'], { homeDir });
    const { errorEnvelope: nfEnvelope } = assertJsonCliContract(notFoundRes, {
      expectExitCode: EXIT_CODES.NOT_FOUND,
    });
    assert.equal(nfEnvelope?.error.code, 'NOT_FOUND');
  });

  it('rejects non-Python-3 interpreters and reports structured details on missing Python 3 (Bugs #8 & #9)', async () => {
    const homeDir = allocTempDir('tsubasa-ext-pyfail-');
    const extDir = writeExtensionFixture(
      homeDir,
      'py-ext',
      {
        name: 'py-ext',
        description: 'Python fixture',
        entry: 'main.py',
        runtime: 'python',
      },
      {
        relativePath: 'main.py',
        content: [
          'import json, os, sys',
          'print(json.dumps({"ok": True, "argv": sys.argv[1:], "transport": os.environ.get("TSUBASA_TRANSPORT")}))',
        ].join('\n'),
      },
    );

    const rejectedProbe = probePythonInterpreter({
      TSUBASA_PYTHON: process.execPath,
      PATH: '',
    });
    assert.equal(rejectedProbe, null);

    if (process.platform !== 'win32') {
      const fakePy2 = path.join(homeDir, 'fake-python2');
      fs.writeFileSync(fakePy2, '#!/bin/sh\necho "Python 2.7.18" >&2\nexit 0\n', 'utf8');
      fs.chmodSync(fakePy2, 0o755);
      assert.equal(
        probePythonInterpreter({ TSUBASA_PYTHON: fakePy2, PATH: '' }, 'linux'),
        null,
      );
    }

    const res = await runCli(['--json', 'ext', 'py-ext', '--probe-arg'], {
      homeDir,
      env: {
        ...emptyPathEnvOverrides(),
        TSUBASA_PYTHON: process.execPath,
      },
    });
    const { errorEnvelope } = assertJsonCliContract(res, { expectExitCode: EXIT_CODES.RUNTIME });
    assert.equal(errorEnvelope?.error.code, 'RUNTIME_ERROR');

    const details = asRecord(errorEnvelope?.error.details, 'missing python error details');
    const expectedEntry = path.resolve(extDir, 'main.py');
    assert.equal(details.extension, 'py-ext');
    assert.equal(details.runtime, 'python');
    assert.equal(details.command, process.execPath);
    assert.equal(details.entryPath, expectedEntry);
    assert.deepEqual(details.argv, [expectedEntry, '--probe-arg']);

    assert.ok(Array.isArray(details.probedInterpreters), 'probedInterpreters must be an array');
    const probed = details.probedInterpreters as Array<Record<string, unknown>>;
    assert.ok(probed.length >= 2, 'should include TSUBASA_PYTHON plus fallback candidates');
    assert.equal(probed[0]?.command, process.execPath);
    assert.equal(probed[0]?.status, 0);
    assert.match(String(probed[0]?.version ?? ''), /^v\d+\./);
  });

  it('executes python extension fixture when Python 3 is installed on host', async (t) => {
    const py = probePythonInterpreter(process.env);
    if (!py) {
      t.skip('No Python 3 interpreter installed on this host');
      return;
    }

    const homeDir = allocTempDir('tsubasa-ext-pyok-');
    writeExtensionFixture(
      homeDir,
      'py-ok',
      {
        name: 'py-ok',
        description: 'Python 3 execution fixture',
        entry: 'main.py',
        runtime: 'python',
      },
      {
        relativePath: 'main.py',
        content: [
          'import json, os, sys',
          'print(json.dumps({"ok": True, "argv": sys.argv[1:], "transport": os.environ.get("TSUBASA_TRANSPORT")}))',
        ].join('\n'),
      },
    );

    const res = await runCli(['ext', 'py-ok', 'alpha', '--beta'], { homeDir });
    assert.equal(res.exitCode, 0, `stderr: ${res.stderr}`);
    const parsed = asRecord(JSON.parse(res.stdout), 'py-ok output');
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.argv, ['alpha', '--beta']);
    assert.equal(parsed.transport, 'local');
  });

  it('executes exec runtime fixture and reports structured spawn error details on unexecutable entry (Bug #9)', async () => {
    const homeDir = allocTempDir('tsubasa-ext-exec-');

    const okDir = writeExtensionFixture(homeDir, 'exec-ok', {
      name: 'exec-ok',
      description: 'Native executable fixture',
      entry: process.platform === 'win32' ? 'runner.exe' : 'runner.sh',
      runtime: 'exec',
    });

    let execArgs: string[];
    if (process.platform === 'win32') {
      const comSpec = process.env.ComSpec ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
      fs.copyFileSync(comSpec, path.join(okDir, 'runner.exe'));
      execArgs = ['/d', '/c', 'echo EXEC_FIXTURE_OK'];
    } else {
      const scriptPath = path.join(okDir, 'runner.sh');
      fs.writeFileSync(scriptPath, '#!/bin/sh\necho "EXEC_FIXTURE_OK:$*"\n', 'utf8');
      fs.chmodSync(scriptPath, 0o755);
      execArgs = ['hello'];
    }

    const okRes = await runCli(['ext', 'exec-ok', ...execArgs], { homeDir });
    assert.equal(okRes.exitCode, 0, `stderr: ${okRes.stderr}`);
    assert.match(okRes.stdout, /EXEC_FIXTURE_OK/);

    const badDir = writeExtensionFixture(
      homeDir,
      'exec-bad',
      {
        name: 'exec-bad',
        description: 'Non-executable file triggers spawn error',
        entry: 'not-exec.txt',
        runtime: 'exec',
      },
      {
        relativePath: 'not-exec.txt',
        content: 'plain text is not an executable binary\n',
        mode: 0o644,
      },
    );

    const badRes = await runCli(['--json', 'ext', 'exec-bad', '--arg1', 'val'], { homeDir });
    const { errorEnvelope } = assertJsonCliContract(badRes, { expectExitCode: EXIT_CODES.RUNTIME });
    assert.equal(errorEnvelope?.error.code, 'RUNTIME_ERROR');

    const details = asRecord(errorEnvelope?.error.details, 'spawn error details');
    const expectedEntry = path.resolve(badDir, 'not-exec.txt');
    assert.equal(details.extension, 'exec-bad');
    assert.equal(details.runtime, 'exec');
    assert.equal(details.command, expectedEntry);
    assert.equal(details.entryPath, expectedEntry);
    assert.deepEqual(details.argv, ['--arg1', 'val']);
    assert.equal(typeof details.errorCode, 'string');
    assert.ok(String(details.errorCode).length > 0, 'errorCode should be non-empty');
  });

  for (const mode of ['compiled', 'tsx'] as const) {
    it(`runs the ${mode} callback argv from an unrelated cwd and keeps the selected transport`, async () => {
      const cwd = allocTempDir('tsubasa unrelated cwd ');
      const { server, homeDir } = await startCallbackServer();
      try {
        writeExtensionFixture(
          homeDir,
          'transport-callback',
          { name: 'transport-callback', description: 'Run CLI status', entry: 'main.mjs', runtime: 'node' },
          {
            relativePath: 'main.mjs',
            content: [
              'import { execFileSync } from "node:child_process";',
              'const command = process.env.TSUBASA_CLI_COMMAND_JSON;',
              'const [bin, ...args] = JSON.parse(command);',
              'const status = execFileSync(bin, [...args, "status", "--json"], { encoding: "utf8" });',
              'process.stdout.write(JSON.stringify({ command, transport: JSON.parse(status).transport }));',
            ].join('\n'),
          }
        );
        const options = { mode, homeDir, cwd, env: { TSUBASA_CLI_COMMAND_JSON: 'stale' } };
        const ext = ['ext', 'transport-callback'];
        const dry = await runCli(['--dry-run', '--json', ...ext], options);
        const { stdoutJson } = assertJsonCliContract(dry, { expectExitCode: 0 });
        const dryEnv = asRecord(stdoutJson?.env, 'dry-run env');
        const expected = mode === 'compiled'
          ? [process.execPath, COMPILED_CLI_PATH]
          : [process.execPath, '--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href, SOURCE_CLI_PATH];
        assert.equal(dryEnv.TSUBASA_CLI_BIN, expected.at(-1));
        assert.equal(dryEnv.TSUBASA_CLI_COMMAND_JSON, JSON.stringify(expected));

        for (const transport of ['http', 'local']) {
          const result = await runCli(transport === 'local' ? ['--local', ...ext] : ext, options);
          const callback = assertJsonCliContract<{
            command: string;
            transport: { mode: string; homeDir: string; serverUrl: string | null };
          }>(result, { expectExitCode: 0 }).stdoutJson;
          assert.equal(callback?.command, dryEnv.TSUBASA_CLI_COMMAND_JSON);
          assert.equal(callback?.transport.mode, transport);
          assert.equal(callback?.transport.homeDir, homeDir);
          assert.equal(callback?.transport.serverUrl, transport === 'http' ? server.url : null);
        }
      } finally {
        await server.close();
      }
    });
  }

  it('honors inherited local mode on lock contention, rejects conflicting URLs and allows --server', async () => {
    const { server, homeDir } = await startCallbackServer();
    try {
      const options = { homeDir, env: { TSUBASA_TRANSPORT: 'local' } };
      const write = await runCli(['mkdir', '/blocked', '--json'], options);
      const blocked = assertJsonCliContract(write, { expectExitCode: 4 });
      assert.equal(blocked.errorEnvelope?.error.code, 'WRITER_LOCK_HELD');
      const conflict = await runCli(['status', '--json'], { ...options, apiUrl: server.url });
      assert.equal(assertJsonCliContract(conflict, { expectExitCode: 2 }).errorEnvelope?.error.code, 'USAGE_ERROR');
      const explicit = await runCli(['--server', server.url, 'status', '--json'], options);
      const status = assertJsonCliContract(explicit, { expectExitCode: 0 }).stdoutJson;
      assert.equal(asRecord(status?.transport, 'explicit transport').mode, 'http');
    } finally {
      await server.close();
    }
  });

  it('exports all pools by default and projects only the selected account fields with flag or env pools', async () => {
    const { server, homeDir, sqlite } = await startCallbackServer();
    try {
      const insertPool = sqlite.prepare(
        'INSERT INTO pools (id, name, slug, drive_folder_name) VALUES (?, ?, ?, ?)'
      );
      insertPool.run(2, 'Summer Archive', 'summer', 'summer');
      sqlite.prepare(
        "INSERT INTO accounts (id, email, display_name, pool_id) VALUES ('archive', 'archive@example.org', 'Archive', 2)"
      ).run();
      const args = ['export', '--entity', 'accounts', '--fields', 'accountRef,poolId', '--format', 'json'];
      const options = { homeDir, env: { TSUBASA_POOL: ' SUMMER archive ' } };
      const filtered = await runCli([...args, '--account', 'arch'], options);
      const account = assertJsonCliContract(filtered, { expectExitCode: 0 }).stdoutJson;
      assert.equal(account?.redacted, true);
      assert.deepEqual(account?.accounts, [{ accountRef: toAccountRef('archive'), poolId: 2 }]);
      assert.doesNotMatch(filtered.stdout, /archive@example.org/);
      const override = await runCli([...args, '--pool', '1', '--account', 'arch'], options);
      assert.deepEqual(assertJsonCliContract(override, { expectExitCode: 0 }).stdoutJson?.accounts, []);
      const all = await runCli(['export', '--entity', 'pools', '--fields', 'id'], { homeDir });
      const pools = assertJsonCliContract<{ pools: { id: number }[] }>(all, { expectExitCode: 0 }).stdoutJson;
      assert.deepEqual(pools?.pools.map((pool) => pool.id).sort(), [1, 2]);

      insertPool.run(3, 'summer archive', 'other', 'other');
      const ambiguous = await runCli([...args, '--json'], options);
      assert.equal(assertJsonCliContract(ambiguous, { expectExitCode: 2 }).errorEnvelope?.error.code, 'AMBIGUOUS_POOL_SELECTOR');
      const missing = await runCli([...args, '--json', '--pool', 'missing'], options);
      assert.equal(assertJsonCliContract(missing, { expectExitCode: 6 }).errorEnvelope?.error.code, 'POOL_NOT_FOUND');
    } finally {
      await server.close();
    }
  });

  it('sets HTTP env contract against live server and runs compiled callback `node "$TSUBASA_CLI_BIN" export --format jsonl`', async (t) => {
    const { server, homeDir, sqlite } = await startCallbackServer();
    t.after(() => server.close());

    const poolsRow = sqlite
      .prepare('SELECT id FROM pools WHERE is_share_pool = 0 ORDER BY sort_order ASC, id ASC LIMIT 1')
      .get() as { id: number } | undefined;
    assert.ok(poolsRow, 'default standard pool should exist');

    const nowSec = Math.floor(Date.now() / 1000);
    sqlite
      .prepare(
        'INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?)',
      )
      .run('folder-ext-callback', poolsRow.id, '/ext-callback-dir', 'ext-callback-dir', nowSec, nowSec);

    writeExtensionFixture(
      homeDir,
      'catalog-callback',
      {
        name: 'catalog-callback',
        description: 'Calls compiled CLI export --format jsonl via TSUBASA_CLI_BIN',
        entry: 'callback.mjs',
        runtime: 'node',
        minSchemaVersion: 1,
      },
      {
        relativePath: 'callback.mjs',
        content: [
          'import { spawnSync } from "node:child_process";',
          'const cliBin = process.env.TSUBASA_CLI_BIN;',
          'const run = spawnSync(process.execPath, [cliBin, "export", "--format", "jsonl"], {',
          '  env: process.env,',
          '  encoding: "utf8",',
          '});',
          'const lines = (run.stdout || "").trim().split(/\\r?\\n/).filter(Boolean);',
          'const records = lines.map((line) => JSON.parse(line));',
          'process.stdout.write(JSON.stringify({',
          '  env: {',
          '    TSUBASA_CLI_BIN: cliBin ?? null,',
          '    TSUBASA_SCHEMA_VERSION: process.env.TSUBASA_SCHEMA_VERSION ?? null,',
          '    TSUBASA_TRANSPORT: process.env.TSUBASA_TRANSPORT ?? null,',
          '    TSUBASA_HOME: process.env.TSUBASA_HOME ?? null,',
          '    TSUBASA_API_URL: process.env.TSUBASA_API_URL ?? null,',
          '    hasApiUrl: Object.prototype.hasOwnProperty.call(process.env, "TSUBASA_API_URL"),',
          '  },',
          '  callbackExitCode: run.status,',
          '  callbackStderr: run.stderr,',
          '  recordTypes: Array.from(new Set(records.map((r) => r._type))),',
          '  folderPaths: records.filter((r) => r._type === "folders").map((r) => r.virtualPath),',
          '}));',
        ].join('\n'),
      },
    );

    const httpRes = await runCli(['ext', 'catalog-callback'], {
      homeDir,
    });
    assert.equal(httpRes.exitCode, 0, `stderr: ${httpRes.stderr}`);
    const httpOut = asRecord(JSON.parse(httpRes.stdout), 'http callback stdout');
    const httpEnv = asRecord(httpOut.env, 'http callback env');
    assert.equal(httpEnv.TSUBASA_CLI_BIN, COMPILED_CLI_PATH);
    assert.equal(httpEnv.TSUBASA_SCHEMA_VERSION, '1');
    assert.equal(httpEnv.TSUBASA_TRANSPORT, 'http');
    assert.equal(httpEnv.TSUBASA_HOME, path.resolve(homeDir));
    assert.equal(httpEnv.TSUBASA_API_URL, server.url);
    assert.equal(httpEnv.hasApiUrl, true);
    assert.equal(httpOut.callbackExitCode, 0, `callback stderr: ${String(httpOut.callbackStderr)}`);
    const recordTypes = httpOut.recordTypes as string[];
    assert.ok(recordTypes.includes('meta'));
    assert.ok(recordTypes.includes('pools'));
    assert.ok(recordTypes.includes('folders'));
    assert.ok((httpOut.folderPaths as string[]).includes('/ext-callback-dir'));

    const localRes = await runCli(['--local', 'ext', 'catalog-callback'], {
      homeDir,
    });
    assert.equal(localRes.exitCode, 0, `stderr: ${localRes.stderr}`);
    const localOut = asRecord(JSON.parse(localRes.stdout), 'local callback stdout');
    const localEnv = asRecord(localOut.env, 'local callback env');
    assert.equal(localEnv.TSUBASA_TRANSPORT, 'local');
    assert.equal(localEnv.TSUBASA_API_URL, null);
    assert.equal(localEnv.hasApiUrl, false);
    assert.equal(localOut.callbackExitCode, 0);
  });

  it('passes through child exit codes and forwards SIGINT (130) and SIGTERM (143)', async () => {
    const homeDir = allocTempDir('tsubasa-ext-signals-');

    writeExtensionFixture(
      homeDir,
      'exit-ext',
      {
        name: 'exit-ext',
        description: 'Exits with requested status code',
        entry: 'exit.mjs',
        runtime: 'node',
      },
      {
        relativePath: 'exit.mjs',
        content: 'process.exit(Number(process.argv[2] ?? 0));\n',
      },
    );

    const exit42 = await runCli(['ext', 'exit-ext', '42'], { homeDir });
    assert.equal(exit42.exitCode, 42);

    writeExtensionFixture(
      homeDir,
      'sig-ext',
      {
        name: 'sig-ext',
        description: 'Signals readiness then waits for termination',
        entry: 'wait.mjs',
        runtime: 'node',
      },
      {
        relativePath: 'wait.mjs',
        content: [
          'import fs from "node:fs";',
          'const pidFile = process.argv[2];',
          'fs.writeFileSync(pidFile + ".tmp", String(process.pid), "utf8");',
          'fs.renameSync(pidFile + ".tmp", pidFile);',
          'const stop = () => { if (!fs.existsSync(pidFile) || fs.existsSync(pidFile + ".stop")) process.exit(1); };',
          'stop();',
          'setInterval(stop, 25);',
          'setTimeout(() => process.exit(2), 25_000);',
          'process.stdout.write(process.argv[3] === "stall" ? "STARTING\\n" : "READY\\n");',
        ].join('\n'),
      },
    );

    const stalledPidFile = path.join(homeDir, 'stalled.pid');
    const stalled = spawnCli(['ext', 'sig-ext', stalledPidFile, 'stall'], { homeDir });
    try {
      await stalled.waitForOutput('stdout', 'STARTING');
      await assert.rejects(stalled.waitForOutput('stdout', 'READY', 50), /Timed out/);
    } finally {
      await stopSignalExtension(stalledPidFile, () => stalled.waitForExit(3_000));
    }
    assert.equal((await stalled.waitForExit()).exitCode, 1);
    const stalledPid = Number(fs.readFileSync(stalledPidFile, 'utf8'));
    assert.equal(isProcessAlive(stalledPid), false);

    for (const [signal, expectedCode] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ] as const) {
      const pidFile = path.join(homeDir, `${signal}.pid`);
      if (process.platform !== 'win32') {
        const proc = spawnCli(['ext', 'sig-ext', pidFile], { homeDir });
        try {
          await proc.waitForOutput('stdout', 'READY', 10_000);
          assert.ok(proc.kill(signal));
          const result = await withCliTimeout(proc.waitForExit(), 10_000, `CLI ignored ${signal}`);
          assert.equal(result.exitCode, expectedCode, `expected ${expectedCode} on ${signal}`);
        } finally {
          await stopSignalExtension(pidFile, () => proc.waitForExit(3_000));
        }
      } else {
        const loaded = loadExtension(homeDir, 'sig-ext', 1);
        const beforeSigInt = process.listenerCount('SIGINT');
        const beforeSigTerm = process.listenerCount('SIGTERM');

        const runPromise = runExtension({
          extension: loaded,
          args: [pidFile],
          cwd: homeDir,
          envOptions: {
            cliBin: COMPILED_CLI_PATH,
            schemaVersion: 1,
            transport: 'local',
            homeDir,
          },
        });

        try {
          await Promise.race([
            waitForFile(pidFile, 10_000),
            runPromise.then((code) => assert.fail(`Extension exited before readiness with code ${code}`)),
          ]);
          process.emit(signal, signal);
          const exitCode = await withCliTimeout(runPromise, 10_000, `Extension ignored ${signal}`);
          assert.equal(exitCode, expectedCode, `expected ${expectedCode} on ${signal}`);
        } finally {
          await stopSignalExtension(pidFile, () => withCliTimeout(runPromise, 3_000, 'Extension did not stop'));
        }
        assert.equal(process.listenerCount('SIGINT'), beforeSigInt);
        assert.equal(process.listenerCount('SIGTERM'), beforeSigTerm);
      }
      assert.ok(fs.existsSync(pidFile));
    }
  });
});
