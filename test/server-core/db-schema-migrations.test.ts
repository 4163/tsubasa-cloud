import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { is, SQL } from 'drizzle-orm';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';

interface PragmaTableInfoRow {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

interface PragmaForeignKeyRow {
  id: number;
  seq: number;
  table: string;
  from: string;
  to: string;
  on_update: string;
  on_delete: string;
  match: string;
}

interface PragmaIndexListRow {
  seq: number;
  name: string;
  unique: number;
  origin: string;
  partial: number;
}

interface PragmaIndexInfoRow {
  seqno: number;
  cid: number;
  name: string;
}

const APP_TABLES = [
  'transfer_job_shares',
  'transfer_job_items',
  'transfer_jobs',
  'drive_outbox',
  'pending_drive_sync',
  'drive_folder_paths',
  'share_links',
  'transfer_logs',
  'files',
  'folders',
  'accounts',
  'pools',
] as const;

const DEPRECATED_INDEXES = [
  'folders_parent_idx',
  'folders_path_idx',
  'files_pool_trashed_idx',
  'files_trashed_idx',
  'transfer_account_ts_idx',
] as const;

function normalizeExpectedDefault(col: ReturnType<typeof getTableConfig>['columns'][number]): string | null {
  if (!col.hasDefault || col.default === undefined) {
    return null;
  }
  if (col.default instanceof SQL) {
    const chunks = col.default.queryChunks
      .map((chunk) => {
        if (typeof chunk === 'string') return chunk;
        if (chunk && typeof chunk === 'object' && 'value' in chunk && Array.isArray(chunk.value)) {
          return chunk.value.join('');
        }
        return String(chunk);
      })
      .join('')
      .trim();
    return chunks.startsWith('(') && chunks.endsWith(')') ? chunks.slice(1, -1).trim() : chunks;
  }
  if (typeof col.default === 'boolean') {
    return col.default ? '1' : '0';
  }
  if (typeof col.default === 'number') {
    return String(col.default);
  }
  if (typeof col.default === 'string') {
    return `'${col.default}'`;
  }
  return String(col.default);
}

describe('DB schema parity, migrations, and renameAccountInDb (S1-2)', () => {
  let env: ServerTestEnv;
  let schemaMod: typeof import('../../src/server/db/schema.js');
  let dbMod: typeof import('../../src/server/db/index.js');
  let initMod: typeof import('../../src/server/db/init.js');

  function dropAllAppTables(userVersion = 0): void {
    env.sqlite.pragma('foreign_keys = OFF');
    try {
      for (const table of APP_TABLES) {
        env.sqlite.exec(`DROP TABLE IF EXISTS ${table};`);
      }
      env.sqlite.pragma(`user_version = ${userVersion}`);
    } finally {
      env.sqlite.pragma('foreign_keys = ON');
    }
  }

  function restoreFreshSchema(): void {
    dropAllAppTables(0);
    initMod.initializeDatabase();
    env.resetServerCoreStateForTests();
  }

  before(async () => {
    env = await createServerTestEnv();
    [schemaMod, dbMod, initMod] = await Promise.all([
      import('../../src/server/db/schema.js'),
      import('../../src/server/db/index.js'),
      import('../../src/server/db/init.js'),
    ]);
  });

  after(async () => {
    await env?.cleanup();
  });

  beforeEach(() => {
    restoreFreshSchema();
  });

  describe('SQLite runtime pragmas and schema reflection parity', () => {
    it('enforces WAL, foreign_keys = ON, busy_timeout = 5000, synchronous = NORMAL, and CURRENT_SCHEMA_VERSION', () => {
      assert.equal(
        String(env.sqlite.pragma('journal_mode', { simple: true })).toLowerCase(),
        'wal'
      );
      assert.equal(Number(env.sqlite.pragma('foreign_keys', { simple: true })), 1);
      assert.equal(Number(env.sqlite.pragma('busy_timeout', { simple: true })), 5000);
      assert.equal(Number(env.sqlite.pragma('synchronous', { simple: true })), 1);
      assert.equal(
        Number(env.sqlite.pragma('user_version', { simple: true })),
        initMod.CURRENT_SCHEMA_VERSION
      );
    });

    it('matches Drizzle schema.ts tables, columns, nullability, defaults, FKs, and indexes against init.ts DDL', () => {
      const drizzleTables = Object.values(schemaMod as Record<string, unknown>).filter(
        (value): value is SQLiteTable => is(value, SQLiteTable)
      );
      assert.equal(drizzleTables.length, APP_TABLES.length);

      const liveTables = (
        env.sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);

      const expectedTableNames = drizzleTables.map((t) => getTableConfig(t).name).sort();
      assert.deepEqual(liveTables, expectedTableNames);

      const allLiveIndexNames = new Set(
        (
          env.sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all() as Array<{ name: string }>
        ).map((row) => row.name)
      );
      for (const deprecated of DEPRECATED_INDEXES) {
        assert.equal(
          allLiveIndexNames.has(deprecated),
          false,
          `Deprecated index ${deprecated} should not exist`
        );
      }

      for (const table of drizzleTables) {
        const config = getTableConfig(table);
        const liveCols = env.sqlite.pragma(`table_info(${config.name})`) as PragmaTableInfoRow[];
        assert.deepEqual(
          liveCols.map((c) => c.name),
          config.columns.map((c) => c.name),
          `Column names mismatch on table ${config.name}`
        );

        const compositePkNames = new Set(
          config.primaryKeys.flatMap((pk) => pk.columns.map((c) => c.name))
        );

        for (const col of config.columns) {
          const live = liveCols.find((c) => c.name === col.name);
          assert.ok(live, `Missing column ${config.name}.${col.name}`);

          const expectedNotNull = col.notNull || col.primary || compositePkNames.has(col.name);
          assert.equal(
            Boolean(live.notnull),
            expectedNotNull,
            `NOT NULL mismatch on ${config.name}.${col.name} (expected ${expectedNotNull}, live ${live.notnull})`
          );

          const expectedPk = col.primary || compositePkNames.has(col.name);
          assert.equal(
            live.pk > 0,
            expectedPk,
            `PRIMARY KEY mismatch on ${config.name}.${col.name}`
          );

          const expectedDefault = normalizeExpectedDefault(col);
          assert.equal(
            live.dflt_value,
            expectedDefault,
            `DEFAULT mismatch on ${config.name}.${col.name}`
          );
        }

        const liveFks = (env.sqlite.pragma(`foreign_key_list(${config.name})`) as PragmaForeignKeyRow[])
          .map((fk) => ({
            from: fk.from,
            table: fk.table,
            to: fk.to,
            onDelete: fk.on_delete.toUpperCase(),
          }))
          .sort((a, b) => `${a.from}:${a.table}:${a.to}`.localeCompare(`${b.from}:${b.table}:${b.to}`));

        const expectedFks = config.foreignKeys
          .flatMap((fk) => {
            const ref = fk.reference();
            const targetTable = getTableConfig(ref.foreignTable).name;
            const onDelete = (fk.onDelete ?? 'no action').toUpperCase();
            return ref.columns.map((fromCol, idx) => ({
              from: fromCol.name,
              table: targetTable,
              to: ref.foreignColumns[idx]!.name,
              onDelete,
            }));
          })
          .sort((a, b) => `${a.from}:${a.table}:${a.to}`.localeCompare(`${b.from}:${b.table}:${b.to}`));

        assert.deepEqual(liveFks, expectedFks, `Foreign key mismatch on table ${config.name}`);

        const liveIndexList = env.sqlite.pragma(`index_list(${config.name})`) as PragmaIndexListRow[];
        const liveIndexesByName = new Map<string, { unique: boolean; columns: string[] }>();
        const liveUniqueAutoColumns = new Set<string>();

        for (const idx of liveIndexList) {
          const idxCols = (env.sqlite.pragma(`index_info(${JSON.stringify(idx.name)})`) as PragmaIndexInfoRow[])
            .sort((a, b) => a.seqno - b.seqno)
            .map((c) => c.name);
          liveIndexesByName.set(idx.name, { unique: Boolean(idx.unique), columns: idxCols });
          if (idx.unique && idxCols.length === 1 && idx.origin === 'u') {
            liveUniqueAutoColumns.add(idxCols[0]!);
          }
        }

        for (const idx of config.indexes) {
          const liveIdx = liveIndexesByName.get(idx.config.name);
          assert.ok(liveIdx, `Missing index ${idx.config.name} on table ${config.name}`);
          assert.equal(
            liveIdx.unique,
            Boolean(idx.config.unique),
            `Unique flag mismatch on index ${idx.config.name}`
          );
          const expectedIdxCols = idx.config.columns.map((c) => ('name' in c ? c.name : String(c)));
          assert.deepEqual(
            liveIdx.columns,
            expectedIdxCols,
            `Column list mismatch on index ${idx.config.name}`
          );
        }

        for (const col of config.columns) {
          if (col.isUnique) {
            assert.equal(
              liveUniqueAutoColumns.has(col.name),
              true,
              `Missing inline UNIQUE constraint on ${config.name}.${col.name}`
            );
          }
        }
      }
    });
  });

  describe('Drive folder path migration and ownership', () => {
    it('upgrades version 7 without discarding sync progress or pending writes', () => {
      env.sqlite.exec(`
        DROP TRIGGER clear_retargeted_drive_folder_paths;
        DROP TABLE drive_folder_paths;
        PRAGMA user_version = 7;
        INSERT INTO accounts (id, email, display_name, last_sync_token, root_folder_id)
          VALUES ('acc', 'acc@example.com', 'Account', 'page-1', 'root');
        INSERT INTO drive_outbox (id, account_id, op_type, payload_json)
          VALUES ('op', 'acc', 'file_trash', '{"driveFileId":"remote"}');
      `);
      initMod.initializeDatabase();
      assert.equal(env.sqlite.pragma('user_version', { simple: true }), initMod.CURRENT_SCHEMA_VERSION);
      assert.equal(env.sqlite.prepare('SELECT last_sync_token FROM accounts').pluck().get(), 'page-1');
      assert.equal(env.sqlite.prepare('SELECT payload_json FROM drive_outbox').pluck().get(), '{"driveFileId":"remote"}');
      env.sqlite.prepare("INSERT INTO drive_folder_paths VALUES ('acc', 'root', 'folder', '/Docs')").run();
      initMod.initializeDatabase();
      assert.equal(env.sqlite.prepare('SELECT virtual_path FROM drive_folder_paths').pluck().get(), '/Docs');
      env.sqlite.prepare("UPDATE accounts SET root_folder_id = 'other' WHERE id = 'acc'").run();
      assert.equal(env.sqlite.prepare('SELECT count(*) FROM drive_folder_paths').pluck().get(), 0);
    });

    it('tracks folder IDs across case-sensitive subtree moves, account renames, merges and deletes', async () => {
      const paths = await import('../../src/server/db/driveFolderPaths.js');
      env.sqlite.exec(`
        INSERT INTO accounts (id, email, display_name, root_folder_id)
          VALUES ('a', 'a@example.com', 'A', 'r'), ('b', 'b@example.com', 'B', 'r');
        INSERT INTO drive_outbox (id, account_id, op_type, payload_json)
          VALUES ('replace', 'b', 'file_rename', '{"conditionalTrash":{"accountId":"a","driveFileId":"old"}}');
      `);
      paths.setDriveFolderPath('a', 'r', 'upper', '/Docs📁');
      paths.setDriveFolderPath('a', 'r', 'nested', '/Docs📁/sub');
      paths.setDriveFolderPath('a', 'r', 'lower', '/docs📁/sub');
      paths.setDriveFolderPath('b', 'r', 'upper', '/Docs📁');
      paths.moveDriveFolderSubtree('a', 'r', '/Docs📁', '/New');
      dbMod.renameAccountInDb('a', 'renamed');
      const replacement = env.sqlite.prepare(
        "SELECT json_extract(payload_json, '$.conditionalTrash.accountId') FROM drive_outbox WHERE id = 'replace'"
      ).pluck();
      assert.equal(replacement.get(), 'renamed');
      assert.equal(paths.getDriveFolderPath('renamed', 'r', 'upper'), '/New');
      assert.equal(paths.getDriveFolderPath('renamed', 'r', 'nested'), '/New/sub');
      assert.equal(paths.getDriveFolderPath('renamed', 'r', 'lower'), '/docs📁/sub');
      assert.equal(paths.getDriveFolderPath('b', 'r', 'upper'), '/Docs📁');
      paths.removeDriveFolderSubtree('renamed', 'r', '/New/sub');
      dbMod.renameAccountInDb('renamed', 'b');
      assert.equal(replacement.get(), 'b');
      assert.equal(paths.getDriveFolderPath('b', 'r', 'upper'), '/Docs📁');
      assert.equal(paths.getDriveFolderPath('b', 'r', 'nested'), undefined);
      assert.equal(paths.getDriveFolderPath('b', 'r', 'lower'), '/docs📁/sub');
      env.sqlite.prepare("DELETE FROM accounts WHERE id = 'b'").run();
      assert.equal(env.sqlite.prepare('SELECT count(*) FROM drive_folder_paths').pluck().get(), 0);
      assert.deepEqual(env.sqlite.pragma('foreign_key_check'), []);
    });
  });

  describe('v6 file path migration', () => {
    beforeEach(() => {
      env.sqlite.exec(`
        PRAGMA user_version = 6;
        UPDATE pools SET sort_order = 0 WHERE id = 1;
        INSERT INTO accounts (id, email, display_name) VALUES ('acc', 'acc@example.com', 'Account');
        INSERT INTO files (id, virtual_path, name, account_id, drive_file_id)
          VALUES ('saved', '/saved.txt/', 'saved.txt', 'acc', 'remote');
        INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id)
          VALUES ('acc', 'remote', '/saved.txt/', 'saved');
      `);
    });

    it('keeps legacy files addressable and updates queued paths without changing IDs or local paths', async () => {
      const { statCatalogPath } = await import('../../src/server/storage/catalogQuery.js');
      env.sqlite.exec(`
        INSERT INTO transfer_jobs (id, kind, status, pool_id, metadata_json)
          VALUES ('job', 'upload', 'paused', 1, '{"virtualPath":"/next.txt/","localPath":"/source/"}'),
                 ('done', 'upload', 'completed', 1, '{"virtualPath":"/saved.txt/"}');
        INSERT INTO transfer_job_items (id, job_id, status, virtual_path, file_name)
          VALUES ('item', 'job', 'paused', '/next.txt/', 'next.txt'),
                 ('old', 'done', 'completed', '/saved.txt/', 'saved.txt');
        INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json)
          VALUES ('move', 'acc', 1, 'file_move', '{"oldVirtualPath":"/old.txt/","newVirtualPath":"/saved.txt/"}'),
                 ('folder', 'acc', 1, 'folder_rename_account', '{"files":[{"id":"saved","newVirtualPath":"/saved.txt/"}]}');
      `);

      initMod.initializeDatabase();

      assert.equal(env.sqlite.pragma('user_version', { simple: true }), initMod.CURRENT_SCHEMA_VERSION);
      assert.equal(env.sqlite.prepare('SELECT sort_order FROM pools WHERE id = 1').pluck().get(), 0);
      const result = statCatalogPath(1, '/saved.txt');
      assert.equal(result?.kind, 'file');
      assert.equal(result.item.id, 'saved');
      assert.equal(result.item.driveFileId, 'remote');
      assert.deepEqual(env.sqlite.prepare('SELECT file_id, virtual_path FROM pending_drive_sync').get(), {
        file_id: 'saved', virtual_path: '/saved.txt',
      });
      assert.deepEqual(env.sqlite.prepare(`
        SELECT i.id, i.virtual_path, json_extract(j.metadata_json, '$.virtualPath') AS metadataPath,
               json_extract(j.metadata_json, '$.localPath') AS localPath
        FROM transfer_job_items i JOIN transfer_jobs j ON j.id = i.job_id ORDER BY i.id
      `).all(), [
        { id: 'item', virtual_path: '/next.txt', metadataPath: '/next.txt', localPath: '/source/' },
        { id: 'old', virtual_path: '/saved.txt', metadataPath: '/saved.txt', localPath: null },
      ]);
      const payloads = env.sqlite.prepare('SELECT payload_json FROM drive_outbox ORDER BY id').pluck().all();
      assert.deepEqual(payloads.map((payload) => JSON.parse(String(payload))), [
        { files: [{ id: 'saved', newVirtualPath: '/saved.txt' }] },
        { oldVirtualPath: '/old.txt', newVirtualPath: '/saved.txt' },
      ]);
      assert.deepEqual(env.sqlite.pragma('foreign_key_check'), []);
    });

    it('leaves unreadable queued JSON intact while migrating catalog paths', () => {
      env.sqlite.exec(`
        INSERT INTO transfer_jobs (id, kind, status, pool_id, metadata_json)
          VALUES ('job', 'upload', 'paused', 1, '{"virtualPath":"/next.txt/"');
        INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json)
          VALUES ('move', 'acc', 1, 'file_move', '{"newVirtualPath":"/saved.txt/"');
      `);
      initMod.initializeDatabase();
      assert.equal(env.sqlite.prepare('SELECT virtual_path FROM files').pluck().get(), '/saved.txt');
      assert.equal(env.sqlite.prepare('SELECT metadata_json FROM transfer_jobs').pluck().get(), '{"virtualPath":"/next.txt/"');
      assert.equal(env.sqlite.prepare('SELECT payload_json FROM drive_outbox').pluck().get(), '{"newVirtualPath":"/saved.txt/"');
    });

    it('keeps both files and the original version when a canonical path is occupied', () => {
      env.sqlite.exec(`
        INSERT INTO files (id, virtual_path, name, account_id, drive_file_id)
          VALUES ('other', '/saved.txt', 'saved.txt', 'acc', 'remote-other');
      `);
      assert.throws(() => initMod.initializeDatabase(), /collision at \/saved\.txt/i);
      assert.equal(env.sqlite.pragma('user_version', { simple: true }), 6);
      assert.equal(env.sqlite.pragma('foreign_keys', { simple: true }), 1);
      assert.deepEqual(env.sqlite.prepare('SELECT id, virtual_path FROM files ORDER BY id').all(), [
        { id: 'other', virtual_path: '/saved.txt' },
        { id: 'saved', virtual_path: '/saved.txt/' },
      ]);
      assert.equal(env.sqlite.prepare('SELECT virtual_path FROM pending_drive_sync').pluck().get(), '/saved.txt/');
    });
  });

  describe('pre-v6 migrations and atomicity', () => {
    it('adds missing is_share_pool, slug, and sort_order columns and backfills slugs on pre-v6 pools', () => {
      dropAllAppTables(3);
      env.sqlite.exec(`
        CREATE TABLE pools (
          id INTEGER PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          drive_folder_name TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
        INSERT INTO pools (id, name, drive_folder_name) VALUES (1, 'Pool 1', '_Tsubasa~ Pool 1');
        INSERT INTO pools (id, name, drive_folder_name) VALUES (2, 'Media Archive', '_Tsubasa~ Pool 2');
      `);

      initMod.initializeDatabase();

      assert.equal(
        Number(env.sqlite.pragma('user_version', { simple: true })),
        initMod.CURRENT_SCHEMA_VERSION
      );

      const cols = env.sqlite.pragma('table_info(pools)') as PragmaTableInfoRow[];
      const slugCol = cols.find((c) => c.name === 'slug');
      assert.ok(slugCol);
      assert.equal(slugCol.notnull, 1);

      const rows = env.sqlite
        .prepare('SELECT id, slug, sort_order as sortOrder, is_share_pool as isSharePool FROM pools ORDER BY id')
        .all() as Array<{ id: number; slug: string; sortOrder: number; isSharePool: number }>;

      assert.deepEqual(rows, [
        { id: 1, slug: 'pool-1', sortOrder: 1, isSharePool: 0 },
        { id: 2, slug: 'media-archive', sortOrder: 2, isSharePool: 0 },
      ]);
    });

    it('migrates v8 pools to v9 with nullable pool_uid and meta_updated_at defaulting to 0', () => {
      dropAllAppTables(8);
      env.sqlite.exec(`
        CREATE TABLE pools (
          id INTEGER PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          slug TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          drive_folder_name TEXT NOT NULL UNIQUE,
          is_share_pool INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
        CREATE UNIQUE INDEX pools_slug_idx ON pools(slug);
        INSERT INTO pools (id, name, slug, sort_order, drive_folder_name)
        VALUES (1, 'Pool 1', 'pool-1', 1, '_Tsubasa~ Pool 1'),
               (2, 'Archive', 'archive', 2, '_Tsubasa~ Pool 2');
      `);

      initMod.initializeDatabase();

      assert.equal(
        Number(env.sqlite.pragma('user_version', { simple: true })),
        initMod.CURRENT_SCHEMA_VERSION
      );
      const cols = env.sqlite.pragma('table_info(pools)') as PragmaTableInfoRow[];
      const poolUidCol = cols.find((c) => c.name === 'pool_uid');
      const metaUpdatedAtCol = cols.find((c) => c.name === 'meta_updated_at');
      assert.ok(poolUidCol);
      assert.equal(poolUidCol.notnull, 0);
      assert.ok(metaUpdatedAtCol);
      assert.equal(metaUpdatedAtCol.notnull, 1);
      assert.equal(metaUpdatedAtCol.dflt_value, '0');

      const rows = env.sqlite
        .prepare('SELECT id, name, slug, pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools ORDER BY id')
        .all();
      assert.deepEqual(rows, [
        { id: 1, name: 'Pool 1', slug: 'pool-1', poolUid: null, metaUpdatedAt: 0 },
        { id: 2, name: 'Archive', slug: 'archive', poolUid: null, metaUpdatedAt: 0 },
      ]);

      dropAllAppTables(0);
      initMod.initializeDatabase();
      const freshPool1 = env.sqlite
        .prepare('SELECT id, name, slug, pool_uid as poolUid, meta_updated_at as metaUpdatedAt FROM pools WHERE id = 1')
        .get();
      assert.deepEqual(freshPool1, {
        id: 1,
        name: 'Pool 1',
        slug: 'pool-1',
        poolUid: null,
        metaUpdatedAt: 0,
      });
    });

    it('migrates v9 transfer_job_items to v10 with nullable verified_hash_source and preserves legacy NULL rows', () => {
      dropAllAppTables(9);
      env.sqlite.exec(`
        CREATE TABLE pools (
          id INTEGER PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          slug TEXT NOT NULL,
          sort_order INTEGER NOT NULL DEFAULT 0,
          drive_folder_name TEXT NOT NULL UNIQUE,
          is_share_pool INTEGER NOT NULL DEFAULT 0,
          pool_uid TEXT,
          meta_updated_at INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
        CREATE TABLE accounts (
          id TEXT PRIMARY KEY NOT NULL,
          email TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          avatar_url TEXT,
          pool_id INTEGER NOT NULL DEFAULT 1 REFERENCES pools(id),
          quota_limit_bytes INTEGER NOT NULL DEFAULT 16106127360,
          quota_used_bytes INTEGER NOT NULL DEFAULT 0,
          sync_state TEXT NOT NULL DEFAULT 'idle',
          is_disabled INTEGER NOT NULL DEFAULT 0,
          last_sync_token TEXT,
          root_folder_id TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
        CREATE TABLE transfer_jobs (
          id TEXT PRIMARY KEY NOT NULL,
          kind TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          pool_id INTEGER REFERENCES pools(id) ON DELETE SET NULL,
          source_pool_id INTEGER REFERENCES pools(id) ON DELETE SET NULL,
          account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
          conflict_policy TEXT NOT NULL DEFAULT 'reject',
          mode TEXT,
          total_items INTEGER NOT NULL DEFAULT 0,
          completed_items INTEGER NOT NULL DEFAULT 0,
          failed_items INTEGER NOT NULL DEFAULT 0,
          skipped_items INTEGER NOT NULL DEFAULT 0,
          total_bytes INTEGER NOT NULL DEFAULT 0,
          transferred_bytes INTEGER NOT NULL DEFAULT 0,
          pause_reason TEXT,
          last_error TEXT,
          metadata_json TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
          completed_at INTEGER
        );
        CREATE TABLE transfer_job_items (
          id TEXT PRIMARY KEY NOT NULL,
          job_id TEXT NOT NULL REFERENCES transfer_jobs(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'pending',
          source_account_id TEXT,
          target_account_id TEXT,
          source_file_id TEXT,
          source_drive_file_id TEXT,
          source_parent_id TEXT,
          dest_drive_file_id TEXT,
          local_path TEXT,
          virtual_path TEXT NOT NULL,
          file_name TEXT NOT NULL,
          mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
          size_bytes INTEGER NOT NULL DEFAULT 0,
          transferred_bytes INTEGER NOT NULL DEFAULT 0,
          mtime_ms INTEGER,
          expected_hash TEXT,
          verified_hash TEXT,
          drive_session_uri TEXT,
          transfer_mode TEXT,
          skip_reason TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        );
        INSERT INTO pools (id, name, slug, sort_order, drive_folder_name)
        VALUES (1, 'Pool 1', 'pool-1', 1, '_Tsubasa~ Pool 1');
        INSERT INTO transfer_jobs (id, kind, status, pool_id)
        VALUES ('legacy-job-1', 'cross_pool_copy', 'completed', 1);
        INSERT INTO transfer_job_items (
          id, job_id, status, virtual_path, file_name, expected_hash, verified_hash
        ) VALUES (
          'legacy-item-1', 'legacy-job-1', 'completed', '/legacy.txt', 'legacy.txt',
          'd41d8cd98f00b204e9800998ecf8427e', 'd41d8cd98f00b204e9800998ecf8427e'
        );
      `);

      initMod.initializeDatabase();

      assert.equal(
        Number(env.sqlite.pragma('user_version', { simple: true })),
        initMod.CURRENT_SCHEMA_VERSION
      );
      const cols = env.sqlite.pragma('table_info(transfer_job_items)') as PragmaTableInfoRow[];
      const sourceCol = cols.find((c) => c.name === 'verified_hash_source');
      assert.ok(sourceCol, 'verified_hash_source column must be added by v10 migration');
      assert.equal(sourceCol.notnull, 0);
      assert.equal(sourceCol.dflt_value, null);

      const legacyRow = env.sqlite
        .prepare(
          `SELECT expected_hash as expectedHash, verified_hash as verifiedHash,
                  verified_hash_source as verifiedHashSource
           FROM transfer_job_items
           WHERE id = 'legacy-item-1'`
        )
        .get();
      assert.deepEqual(legacyRow, {
        expectedHash: 'd41d8cd98f00b204e9800998ecf8427e',
        verifiedHash: 'd41d8cd98f00b204e9800998ecf8427e',
        verifiedHashSource: null,
      });

      initMod.initializeDatabase();
      assert.equal(
        Number(env.sqlite.pragma('user_version', { simple: true })),
        initMod.CURRENT_SCHEMA_VERSION
      );
    });

    it('rewrites legacy low-ID Share Pool into reserved ID 1_000_000 across all referencing tables', () => {
      env.sqlite.pragma('user_version = 5');
      env.sqlite
        .prepare(
          `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
           VALUES (2, 'Share Pool', 'old-share', 2, '_Tsubasa~ Share Pool', 1)`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO accounts (id, email, display_name, pool_id)
           VALUES ('acc-p1', 'p1@example.com', 'P1', 1),
                  ('acc-share', 'share@example.com', 'Share', 2)`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO folders (id, pool_id, virtual_path, name, parent_folder_id)
           VALUES ('1:/docs', 1, '/docs', 'docs', NULL),
                  ('2:/batch', 2, '/batch', 'batch', NULL),
                  ('2:/batch/sub', 2, '/batch/sub', 'sub', '2:/batch'),
                  ('custom-folder-id', 2, '/batch/custom', 'custom', '2:/batch')`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id, folder_id)
           VALUES ('f-p1', 1, '/docs/a.txt', 'a.txt', 10, 'acc-p1', 'drv-1', '1:/docs'),
                  ('f-share', 2, '/batch/sub/b.txt', 'b.txt', 20, 'acc-share', 'drv-2', '2:/batch/sub')`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO share_links (id, pool_id, batch_folder_name, account_id, drive_folder_id, web_view_link)
           VALUES ('sl-1', 2, 'batch', 'acc-share', 'drv-f', 'https://drive.google.com/folders/drv-f')`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json)
           VALUES ('ob-1', 'acc-share', 2, 'file_trash', '{}')`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO transfer_jobs (id, kind, status, pool_id, source_pool_id, account_id)
           VALUES ('job-dest', 'cross_pool_move', 'completed', 2, 1, 'acc-share'),
                  ('job-src', 'cross_pool_move', 'completed', 1, 2, 'acc-p1')`
        )
        .run();

      initMod.initializeDatabase();

      assert.equal(
        Number(env.sqlite.pragma('user_version', { simple: true })),
        initMod.CURRENT_SCHEMA_VERSION
      );
      assert.equal(Number(env.sqlite.pragma('foreign_keys', { simple: true })), 1);
      assert.deepEqual(env.sqlite.pragma('foreign_key_check'), []);

      const sharePool = env.sqlite
        .prepare('SELECT id, slug, sort_order as sortOrder, is_share_pool as isSharePool FROM pools WHERE is_share_pool = 1')
        .get() as { id: number; slug: string; sortOrder: number; isSharePool: number } | undefined;
      assert.deepEqual(sharePool, {
        id: 1_000_000,
        slug: 'share',
        sortOrder: 1_000_000,
        isSharePool: 1,
      });
      assert.equal(env.sqlite.prepare('SELECT 1 FROM pools WHERE id = 2').get(), undefined);

      const shareFolders = env.sqlite
        .prepare('SELECT id, pool_id as poolId, parent_folder_id as parentFolderId FROM folders WHERE pool_id = 1000000 ORDER BY virtual_path')
        .all();
      assert.deepEqual(shareFolders, [
        { id: '1000000:/batch', poolId: 1_000_000, parentFolderId: null },
        { id: 'custom-folder-id', poolId: 1_000_000, parentFolderId: '1000000:/batch' },
        { id: '1000000:/batch/sub', poolId: 1_000_000, parentFolderId: '1000000:/batch' },
      ]);

      const shareFile = env.sqlite
        .prepare("SELECT pool_id as poolId, folder_id as folderId FROM files WHERE id = 'f-share'")
        .get();
      assert.deepEqual(shareFile, { poolId: 1_000_000, folderId: '1000000:/batch/sub' });

      const p1File = env.sqlite
        .prepare("SELECT pool_id as poolId, folder_id as folderId FROM files WHERE id = 'f-p1'")
        .get();
      assert.deepEqual(p1File, { poolId: 1, folderId: '1:/docs' });

      assert.equal(
        (env.sqlite.prepare("SELECT pool_id as poolId FROM accounts WHERE id = 'acc-share'").get() as { poolId: number }).poolId,
        1_000_000
      );
      assert.equal(
        (env.sqlite.prepare("SELECT pool_id as poolId FROM share_links WHERE id = 'sl-1'").get() as { poolId: number }).poolId,
        1_000_000
      );
      assert.equal(
        (env.sqlite.prepare("SELECT pool_id as poolId FROM drive_outbox WHERE id = 'ob-1'").get() as { poolId: number }).poolId,
        1_000_000
      );
      assert.deepEqual(
        env.sqlite
          .prepare('SELECT id, pool_id as poolId, source_pool_id as sourcePoolId FROM transfer_jobs ORDER BY id')
          .all(),
        [
          { id: 'job-dest', poolId: 1_000_000, sourcePoolId: 1 },
          { id: 'job-src', poolId: 1, sourcePoolId: 1_000_000 },
        ]
      );
    });

    it('rolls back atomically without advancing user_version when reserved Share Pool ID 1_000_000 collides', () => {
      env.sqlite.pragma('user_version = 5');
      env.sqlite
        .prepare(
          `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
           VALUES (2, 'Legacy Share', 'legacy-share', 0, '_Tsubasa~ Legacy Share', 1),
                  (1000000, 'Conflicting Pool', 'conflict', 0, '_Tsubasa~ Conflict', 0)`
        )
        .run();

      assert.throws(() => initMod.initializeDatabase(), /1000000|reserved pool ID/i);

      assert.equal(Number(env.sqlite.pragma('user_version', { simple: true })), 5);
      assert.equal(Number(env.sqlite.pragma('foreign_keys', { simple: true })), 1);

      const rows = env.sqlite
        .prepare('SELECT id, slug, sort_order as sortOrder FROM pools ORDER BY id')
        .all();
      assert.deepEqual(rows, [
        { id: 1, slug: 'pool-1', sortOrder: 1 },
        { id: 2, slug: 'legacy-share', sortOrder: 0 },
        { id: 1_000_000, slug: 'conflict', sortOrder: 0 },
      ]);
    });

    it('rolls back atomically without advancing user_version when multiple legacy Share Pools exist', () => {
      env.sqlite.pragma('user_version = 5');
      env.sqlite.exec('DROP INDEX IF EXISTS accounts_pool_idx;');
      env.sqlite
        .prepare(
          `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
           VALUES (2, 'Legacy Share A', 'legacy-share-a', 0, '_Tsubasa~ Legacy Share A', 1),
                  (3, 'Legacy Share B', 'legacy-share-b', 0, '_Tsubasa~ Legacy Share B', 1)`
        )
        .run();

      assert.throws(() => initMod.initializeDatabase(), /multiple legacy share pools/i);

      assert.equal(Number(env.sqlite.pragma('user_version', { simple: true })), 5);
      assert.equal(Number(env.sqlite.pragma('foreign_keys', { simple: true })), 1);
      assert.equal(
        env.sqlite
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'accounts_pool_idx'")
          .get(),
        undefined
      );

      const rows = env.sqlite
        .prepare('SELECT id, slug, is_share_pool as isSharePool FROM pools ORDER BY id')
        .all();
      assert.deepEqual(rows, [
        { id: 1, slug: 'pool-1', isSharePool: 0 },
        { id: 2, slug: 'legacy-share-a', isSharePool: 1 },
        { id: 3, slug: 'legacy-share-b', isSharePool: 1 },
      ]);
    });

    it('resolves duplicate slugs and pre-existing pools_slug_idx share-slug conflicts cleanly', () => {
      env.sqlite.pragma('user_version = 5');
      env.sqlite.exec('DROP INDEX IF EXISTS pools_slug_idx;');
      env.sqlite
        .prepare(
          `INSERT INTO pools (id, name, slug, sort_order, drive_folder_name, is_share_pool)
           VALUES (2, 'Regular Share', 'share', 0, '_Tsubasa~ Pool 2', 0),
                  (3, 'Photos', '', 0, '_Tsubasa~ Pool 3', 0),
                  (4, 'Photos', 'photos', 0, '_Tsubasa~ Pool 4', 0),
                  (1000000, 'Share Pool', 'old-share', 0, '_Tsubasa~ Share Pool', 1)`
        )
        .run();
      env.sqlite.exec('CREATE UNIQUE INDEX pools_slug_idx ON pools(slug);');

      initMod.initializeDatabase();

      assert.equal(
        Number(env.sqlite.pragma('user_version', { simple: true })),
        initMod.CURRENT_SCHEMA_VERSION
      );

      const rows = env.sqlite
        .prepare('SELECT id, slug, sort_order as sortOrder, is_share_pool as isSharePool FROM pools ORDER BY id')
        .all() as Array<{ id: number; slug: string; sortOrder: number; isSharePool: number }>;

      const slugs = rows.map((r) => r.slug);
      assert.equal(new Set(slugs).size, slugs.length, 'All pool slugs must be unique');

      const byId = new Map(rows.map((r) => [r.id, r]));
      assert.equal(byId.get(1_000_000)?.slug, 'share');
      assert.equal(byId.get(1_000_000)?.sortOrder, 1_000_000);
      assert.notEqual(byId.get(2)?.slug, 'share');
      assert.equal(byId.get(3)?.slug, 'photos');
      assert.equal(byId.get(4)?.slug, 'photos-2');
      assert.equal(byId.get(3)?.sortOrder, 3);
      assert.equal(byId.get(4)?.sortOrder, 4);

      initMod.initializeDatabase();
      const afterRerun = env.sqlite
        .prepare('SELECT id, slug, sort_order as sortOrder, is_share_pool as isSharePool FROM pools ORDER BY id')
        .all();
      assert.deepEqual(afterRerun, rows);
    });
  });

  describe('renameAccountInDb, buildDirectoryPrefixBounds, and openReadOnlySnapshot', () => {
    it('performs plain rename to an email target, reassigns child tables, and bumps pool revision', () => {
      env.sqlite
        .prepare(
          `INSERT INTO accounts (id, email, display_name, pool_id)
           VALUES ('cred-1', 'cred-1', 'Alice', 1)`
        )
        .run();
      env.sqlite
        .prepare(
          `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id)
           VALUES ('f1', 1, '/a.txt', 'a.txt', 100, 'cred-1', 'drv-a')`
        )
        .run();
      env.sqlite
        .prepare(
          `INSERT INTO transfer_logs (id, account_id, transfer_type, byte_count, timestamp)
           VALUES ('tl1', 'cred-1', 'upload', 100, 1000)`
        )
        .run();
      env.sqlite
        .prepare(
          `INSERT INTO drive_outbox (id, account_id, pool_id, op_type, payload_json)
           VALUES ('ob1', 'cred-1', 1, 'file_trash', '{}')`
        )
        .run();

      const revBefore = dbMod.getPoolRevision(1);
      dbMod.renameAccountInDb('cred-1', 'alice@example.com');
      const revAfter = dbMod.getPoolRevision(1);

      assert.ok(revAfter > revBefore, 'Pool revision should bump when files are reassigned');

      const acc = env.sqlite
        .prepare("SELECT id, email FROM accounts WHERE id = 'alice@example.com'")
        .get();
      assert.deepEqual(acc, { id: 'alice@example.com', email: 'alice@example.com' });
      assert.equal(env.sqlite.prepare("SELECT 1 FROM accounts WHERE id = 'cred-1'").get(), undefined);
      assert.equal(
        (env.sqlite.prepare("SELECT account_id as id FROM files WHERE id = 'f1'").get() as { id: string }).id,
        'alice@example.com'
      );
      assert.equal(
        (env.sqlite.prepare("SELECT account_id as id FROM transfer_logs WHERE id = 'tl1'").get() as { id: string }).id,
        'alice@example.com'
      );
      assert.equal(
        (env.sqlite.prepare("SELECT account_id as id FROM drive_outbox WHERE id = 'ob1'").get() as { id: string }).id,
        'alice@example.com'
      );
    });

    it('preserves existing email when renaming to a non-email account ID unless newEmail is explicitly passed', () => {
      env.sqlite
        .prepare(
          `INSERT INTO accounts (id, email, display_name, pool_id)
           VALUES ('acc-1', 'alice@example.com', 'Alice', 1)`
        )
        .run();

      dbMod.renameAccountInDb('acc-1', 'acc-renamed');
      assert.deepEqual(
        env.sqlite.prepare("SELECT id, email FROM accounts WHERE id = 'acc-renamed'").get(),
        { id: 'acc-renamed', email: 'alice@example.com' }
      );

      dbMod.renameAccountInDb('acc-renamed', 'acc-final', { newEmail: 'alice2@example.com' });
      assert.deepEqual(
        env.sqlite.prepare("SELECT id, email FROM accounts WHERE id = 'acc-final'").get(),
        { id: 'acc-final', email: 'alice2@example.com' }
      );
    });

    it('merges into an existing target account and deduplicates share_links, pending_drive_sync, and transfer_job_shares', () => {
      env.sqlite
        .prepare(
          `INSERT INTO accounts (id, email, display_name, pool_id)
           VALUES ('old@example.com', 'old@example.com', 'Old', 1),
                  ('target@example.com', 'target@example.com', 'Target', 1)`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id)
           VALUES ('f-old', 1, '/old.txt', 'old.txt', 50, 'old@example.com', 'drv-old'),
                  ('f-target', 1, '/target.txt', 'target.txt', 60, 'target@example.com', 'drv-target')`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO share_links (id, pool_id, batch_folder_name, account_id, drive_folder_id, web_view_link)
           VALUES ('sl-old-conflict', 1, 'batch-shared', 'old@example.com', 'd1', 'https://x/1'),
                  ('sl-target-conflict', 1, 'batch-shared', 'target@example.com', 'd2', 'https://x/2'),
                  ('sl-old-unique', 1, 'batch-unique', 'old@example.com', 'd3', 'https://x/3')`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO pending_drive_sync (account_id, drive_file_id, virtual_path, file_id)
           VALUES ('old@example.com', 'drv-dup', '/dup.txt', 'f-old'),
                  ('target@example.com', 'drv-dup', '/dup.txt', 'f-target'),
                  ('old@example.com', 'drv-only-old', '/only.txt', 'f-old')`
        )
        .run();

      env.sqlite
        .prepare(
          `INSERT INTO transfer_jobs (id, kind, status, pool_id, account_id)
           VALUES ('job-1', 'account_evacuate', 'running', 1, 'old@example.com')`
        )
        .run();
      env.sqlite
        .prepare(
          `INSERT INTO transfer_job_items (id, job_id, source_account_id, target_account_id, virtual_path, file_name)
           VALUES ('ji-1', 'job-1', 'old@example.com', 'old@example.com', '/old.txt', 'old.txt')`
        )
        .run();
      env.sqlite
        .prepare(
          `INSERT INTO transfer_job_shares (job_id, source_folder_id, target_account_id, permission_id, source_account_id)
           VALUES ('job-1', 'sf-1', 'old@example.com', 'perm-dup', 'old@example.com'),
                  ('job-1', 'sf-1', 'target@example.com', 'perm-dup', 'target@example.com'),
                  ('job-1', 'sf-2', 'old@example.com', 'perm-uniq', 'old@example.com')`
        )
        .run();

      const revBefore = dbMod.getPoolRevision(1);
      dbMod.renameAccountInDb('old@example.com', 'target@example.com');
      assert.ok(dbMod.getPoolRevision(1) > revBefore);

      assert.equal(env.sqlite.prepare("SELECT 1 FROM accounts WHERE id = 'old@example.com'").get(), undefined);
      assert.deepEqual(
        env.sqlite.prepare('SELECT id, account_id as accountId FROM files ORDER BY id').all(),
        [
          { id: 'f-old', accountId: 'target@example.com' },
          { id: 'f-target', accountId: 'target@example.com' },
        ]
      );
      assert.deepEqual(
        env.sqlite.prepare('SELECT id, account_id as accountId FROM share_links ORDER BY id').all(),
        [
          { id: 'sl-old-unique', accountId: 'target@example.com' },
          { id: 'sl-target-conflict', accountId: 'target@example.com' },
        ]
      );
      assert.deepEqual(
        env.sqlite
          .prepare('SELECT account_id as accountId, drive_file_id as driveFileId FROM pending_drive_sync ORDER BY drive_file_id')
          .all(),
        [
          { accountId: 'target@example.com', driveFileId: 'drv-dup' },
          { accountId: 'target@example.com', driveFileId: 'drv-only-old' },
        ]
      );
      assert.deepEqual(
        env.sqlite
          .prepare('SELECT source_account_id as src, target_account_id as dst FROM transfer_job_items WHERE id = \'ji-1\'')
          .get(),
        { src: 'target@example.com', dst: 'target@example.com' }
      );
      assert.deepEqual(
        env.sqlite
          .prepare(
            'SELECT source_folder_id as sf, target_account_id as dst, permission_id as perm, source_account_id as src FROM transfer_job_shares ORDER BY source_folder_id'
          )
          .all(),
        [
          { sf: 'sf-1', dst: 'target@example.com', perm: 'perm-dup', src: 'target@example.com' },
          { sf: 'sf-2', dst: 'target@example.com', perm: 'perm-uniq', src: 'target@example.com' },
        ]
      );
    });

    it('rolls back without bumping pool revision when source is missing and target account does not exist', () => {
      env.sqlite
        .prepare(
          `INSERT INTO transfer_jobs (id, kind, status, pool_id)
           VALUES ('job-orphan', 'account_evacuate', 'failed', 1)`
        )
        .run();
      env.sqlite
        .prepare(
          `INSERT INTO transfer_job_items (id, job_id, source_account_id, target_account_id, virtual_path, file_name)
           VALUES ('ji-orphan', 'job-orphan', 'ghost-old', 'ghost-old', '/x.bin', 'x.bin')`
        )
        .run();

      env.sqlite.pragma('foreign_keys = OFF');
      try {
        env.sqlite
          .prepare(
            `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, account_id, drive_file_id)
             VALUES ('f-orphan', 1, '/orphan.bin', 'orphan.bin', 12, 'ghost-old', 'drv-orphan')`
          )
          .run();
      } finally {
        env.sqlite.pragma('foreign_keys = ON');
      }

      const revBefore = dbMod.getPoolRevision(1);
      assert.throws(
        () => dbMod.renameAccountInDb('ghost-old', 'missing-target'),
        /missing target account/i
      );

      assert.equal(dbMod.getPoolRevision(1), revBefore);
      assert.deepEqual(
        env.sqlite
          .prepare("SELECT source_account_id as src, target_account_id as dst FROM transfer_job_items WHERE id = 'ji-orphan'")
          .get(),
        { src: 'ghost-old', dst: 'ghost-old' }
      );
      assert.equal(
        (env.sqlite.prepare("SELECT account_id as id FROM files WHERE id = 'f-orphan'").get() as { id: string }).id,
        'ghost-old'
      );

      dbMod.renameAccountInDb('never-existed-old', 'never-existed-new');
      assert.equal(dbMod.getPoolRevision(1), revBefore);
    });

    it('normalizes paths in buildDirectoryPrefixBounds and opens a read-only WAL snapshot', () => {
      assert.deepEqual(dbMod.buildDirectoryPrefixBounds('/'), { lower: '/', upper: '0' });
      assert.deepEqual(dbMod.buildDirectoryPrefixBounds(''), { lower: '/', upper: '0' });
      assert.deepEqual(dbMod.buildDirectoryPrefixBounds('docs'), {
        lower: '/docs/',
        upper: '/docs0',
      });
      assert.deepEqual(dbMod.buildDirectoryPrefixBounds('/docs/'), {
        lower: '/docs/',
        upper: '/docs0',
      });
      assert.deepEqual(dbMod.buildDirectoryPrefixBounds('\\docs\\sub\\'), {
        lower: '/docs/sub/',
        upper: '/docs/sub0',
      });

      const snapshot = dbMod.openReadOnlySnapshot();
      assert.ok(snapshot !== null);
      try {
        const pool1 = snapshot.prepare('SELECT id, slug FROM pools WHERE id = 1').get();
        assert.deepEqual(pool1, { id: 1, slug: 'pool-1' });
        assert.throws(
          () => snapshot.prepare("UPDATE pools SET name = 'Mutated' WHERE id = 1").run(),
          /readonly/i
        );
      } finally {
        snapshot.close();
      }
    });
  });
});
