import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDemoFetch, resetDemoState } from '../../src/client/demo/index.js';
import { SHARE_POOL_SLUG as DEMO_SHARE_POOL_SLUG } from '../../src/client/demo/handlers.js';
import { readNdjsonEvents } from '../../src/client/utils/moveProgress.js';
import type { AccountMoveProgressEvent } from '../../src/client/types.js';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';

interface MemoryStoreSchema {
  keyPath: string;
  records: Map<string, unknown>;
  indexes: Map<string, string | string[]>;
}

function serializeKey(key: unknown): string {
  return JSON.stringify(key);
}

function extractKey(record: unknown, keyPath: string | string[]): unknown {
  if (!record || typeof record !== 'object') return undefined;
  const obj = record as Record<string, unknown>;
  if (Array.isArray(keyPath)) {
    return keyPath.map((k) => obj[k]);
  }
  return obj[keyPath];
}

function createMemoryIndexedDb(): IDBFactory {
  const databases = new Map<string, Map<string, MemoryStoreSchema>>();

  function makeRequest<T>(executor: () => T): IDBRequest<T> {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
      onerror: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
    } as unknown as IDBRequest<T>;

    queueMicrotask(() => {
      try {
        (req as { result: T }).result = executor();
        req.onsuccess?.call(req, new Event('success'));
      } catch (err) {
        (req as { error: DOMException }).error =
          err instanceof DOMException ? err : new DOMException(String(err));
        req.onerror?.call(req, new Event('error'));
      }
    });
    return req;
  }

  function makeDatabase(name: string, stores: Map<string, MemoryStoreSchema>): IDBDatabase {
    const db = {
      name,
      version: 1,
      onversionchange: null as ((this: IDBDatabase, ev: IDBVersionChangeEvent) => unknown) | null,
      objectStoreNames: {
        contains: (storeName: string) => stores.has(storeName),
      } as DOMStringList,
      createObjectStore(storeName: string, options?: IDBObjectStoreParameters) {
        const keyPath = typeof options?.keyPath === 'string' ? options.keyPath : 'id';
        const schema: MemoryStoreSchema = {
          keyPath,
          records: new Map(),
          indexes: new Map(),
        };
        stores.set(storeName, schema);
        return {
          createIndex(indexName: string, idxKeyPath: string | string[]) {
            schema.indexes.set(indexName, idxKeyPath);
            return {} as IDBIndex;
          },
        } as unknown as IDBObjectStore;
      },
      transaction(_storeNames: string | string[]) {
        let scheduled = false;
        let completed = false;
        let oncompleteHandler: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
        const tx = {
          error: null as DOMException | null,
          get oncomplete() {
            return oncompleteHandler;
          },
          set oncomplete(fn: ((this: IDBTransaction, ev: Event) => unknown) | null) {
            oncompleteHandler = fn;
            if (completed && fn) {
              queueMicrotask(() => fn.call(tx, new Event('complete')));
            }
          },
          onerror: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
          onabort: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
          objectStore(storeName: string) {
            const schema = stores.get(storeName);
            if (!schema) {
              throw new Error(`Missing object store: ${storeName}`);
            }
            scheduleComplete();
            return {
              get(key: IDBValidKey) {
                return makeRequest(() => {
                  const val = schema.records.get(serializeKey(key));
                  return val === undefined ? undefined : structuredClone(val);
                });
              },
              getAll() {
                return makeRequest(() =>
                  Array.from(schema.records.values(), (val) => structuredClone(val))
                );
              },
              put(value: unknown) {
                const key = extractKey(value, schema.keyPath);
                schema.records.set(serializeKey(key), structuredClone(value));
                return makeRequest(() => key as IDBValidKey);
              },
              delete(key: IDBValidKey) {
                schema.records.delete(serializeKey(key));
                return makeRequest(() => undefined);
              },
              clear() {
                schema.records.clear();
                return makeRequest(() => undefined);
              },
              index(indexName: string) {
                const idxKeyPath = schema.indexes.get(indexName);
                if (!idxKeyPath) {
                  throw new Error(`Missing index ${indexName} on ${storeName}`);
                }
                return {
                  getAll(query?: IDBValidKey | IDBKeyRange) {
                    return makeRequest(() => {
                      const expected = query === undefined ? null : serializeKey(query);
                      const matches: unknown[] = [];
                      for (const value of schema.records.values()) {
                        if (
                          expected === null ||
                          serializeKey(extractKey(value, idxKeyPath)) === expected
                        ) {
                          matches.push(structuredClone(value));
                        }
                      }
                      return matches;
                    });
                  },
                };
              },
            } as unknown as IDBObjectStore;
          },
        } as unknown as IDBTransaction;

        function scheduleComplete(): void {
          if (scheduled) return;
          scheduled = true;
          setImmediate(() => {
            completed = true;
            oncompleteHandler?.call(tx, new Event('complete'));
          });
        }

        scheduleComplete();
        return tx;
      },
      close() {
        // no-op for in-memory shim
      },
    } as unknown as IDBDatabase;
    return db;
  }

  return {
    open(name: string) {
      const req = {
        result: undefined as unknown as IDBDatabase,
        error: null as DOMException | null,
        onupgradeneeded: null as ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null,
        onsuccess: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onerror: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
      } as unknown as IDBOpenDBRequest;

      queueMicrotask(() => {
        let stores = databases.get(name);
        const isNew = !stores;
        if (!stores) {
          stores = new Map();
          databases.set(name, stores);
        }
        const db = makeDatabase(name, stores);
        (req as { result: IDBDatabase }).result = db;
        if (isNew) {
          req.onupgradeneeded?.call(req, new Event('upgradeneeded') as IDBVersionChangeEvent);
        }
        req.onsuccess?.call(req, new Event('success'));
      });
      return req;
    },
    deleteDatabase(name: string) {
      const req = {
        result: undefined,
        error: null as DOMException | null,
        onsuccess: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onerror: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onblocked: null as ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null,
      } as unknown as IDBOpenDBRequest;

      queueMicrotask(() => {
        databases.delete(name);
        req.onsuccess?.call(req, new Event('success'));
      });
      return req;
    },
  } as unknown as IDBFactory;
}

function collectClientSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'demo') continue;
      results.push(...collectClientSourceFiles(full));
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      results.push(full);
    }
  }
  return results;
}

interface DiscoveredRoute {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  pattern: string;
}

function extractClientApiRoutes(clientRoot: string): DiscoveredRoute[] {
  const discovered = new Map<string, DiscoveredRoute>();
  const rpcRegex =
    /client\.api((?:\.[A-Za-z0-9_$]+|\['[^']+'\]|\["[^"]+"\])+)\.\$(get|post|patch|delete|path)\b/g;
  const rawUrlRegex = /['"`](\/api\/[^'"`?\s]+)(?:\?[^'"`]*)?['"`]/g;

  for (const filePath of collectClientSourceFiles(clientRoot)) {
    const content = fs.readFileSync(filePath, 'utf8');

    for (const match of content.matchAll(rpcRegex)) {
      const chain = match[1];
      const verb = match[2];
      const segments: string[] = [];
      for (const segMatch of chain.matchAll(/\.([A-Za-z0-9_$]+)|\[['"]([^'"]+)['"]\]/g)) {
        segments.push(segMatch[1] ?? segMatch[2]);
      }
      const pattern = `/api/${segments.join('/')}`;
      const method: DiscoveredRoute['method'] =
        verb === 'path' ? 'POST' : (verb.toUpperCase() as DiscoveredRoute['method']);
      discovered.set(`${method} ${pattern}`, { method, pattern });
    }

    for (const match of content.matchAll(rawUrlRegex)) {
      const raw = match[1].replace(/\$\{[^}]+\}/g, ':param');
      const method: DiscoveredRoute['method'] = raw.includes('/upload') ? 'POST' : 'GET';
      discovered.set(`${method} ${raw}`, { method, pattern: raw });
    }
  }

  return Array.from(discovered.values()).sort((a, b) =>
    `${a.method} ${a.pattern}`.localeCompare(`${b.method} ${b.pattern}`)
  );
}

const DEMO_INTERCEPTED_BINARY_ROUTES = new Set([
  'POST /api/files/upload',
  'GET /api/files/:param/download',
  'POST /api/items/download',
  'GET /api/items/download/:param',
]);

function materializeRoutePath(pattern: string): string {
  return pattern
    .replace('/:accountId', '/demo-acc-1')
    .replace('/:id', '/1')
    .replace('/:param', '/1');
}

function assertKeySuperset(
  actual: Record<string, unknown>,
  expectedKeys: readonly string[],
  label: string
): void {
  const actualKeys = new Set(Object.keys(actual));
  for (const key of expectedKeys) {
    assert.ok(actualKeys.has(key), `${label}: missing key "${key}" (got: ${Array.from(actualKeys).join(', ')})`);
  }
}

describe('S3-2 demo-vs-server route and payload parity', () => {
  let env: ServerTestEnv;
  let serverApp: ReturnType<ServerTestEnv['createApp']>;
  let demoFetch: typeof fetch;
  let previousIndexedDb: IDBFactory | undefined;
  let previousBroadcastChannel: typeof BroadcastChannel | undefined;
  let resetDriveRuntimeStateForTests: () => void;

  before(async () => {
    previousIndexedDb = globalThis.indexedDB;
    previousBroadcastChannel = globalThis.BroadcastChannel;
    Object.defineProperty(globalThis, 'indexedDB', {
      value: createMemoryIndexedDb(),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    env = await createServerTestEnv();
    const driveDebugMod = await import('../../src/server/drive/debugState.js');
    resetDriveRuntimeStateForTests = driveDebugMod.resetDriveRuntimeStateForTests;
    assert.equal(typeof resetDriveRuntimeStateForTests, 'function');
    serverApp = env.createApp({ enableHttpLogger: false });
    demoFetch = createDemoFetch();
    await resetDemoState();
  });

  async function seedServerParityFixture(): Promise<void> {
    const { accounts, files, folders } = await import('../../src/server/db/schema.js');

    env.reset(resetDriveRuntimeStateForTests);
    const now = new Date();
    env.db.insert(accounts).values([
      {
        id: 'acc-1',
        email: 'alpha@example.com',
        displayName: 'Alpha',
        poolId: 1,
        quotaLimitBytes: 15_000_000_000,
        quotaUsedBytes: 1_000_000_000,
        syncState: 'idle',
        isDisabled: false,
        rootFolderId: 'root-1',
      },
      {
        id: 'acc-2',
        email: 'beta@example.com',
        displayName: 'Beta',
        poolId: 1,
        quotaLimitBytes: 15_000_000_000,
        quotaUsedBytes: 500_000_000,
        syncState: 'idle',
        isDisabled: false,
        rootFolderId: 'root-2',
      },
    ]).run();

    env.db.insert(folders).values([
      {
        id: '1:/Docs',
        poolId: 1,
        virtualPath: '/Docs',
        name: 'Docs',
        parentFolderId: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: '1:/Target',
        poolId: 1,
        virtualPath: '/Target',
        name: 'Target',
        parentFolderId: null,
        createdAt: now,
        updatedAt: now,
      },
    ]).run();

    env.db.insert(files).values([
      {
        id: 'srv-file-1',
        poolId: 1,
        virtualPath: '/Docs/dup.txt',
        name: 'dup.txt',
        sizeBytes: 1024,
        mimeType: 'text/plain',
        hash: 'abc123',
        accountId: 'acc-1',
        driveFileId: 'drv-1',
        folderId: '1:/Docs',
        isTrashed: false,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: 'srv-file-2',
        poolId: 1,
        virtualPath: '/Target/dup.txt',
        name: 'dup.txt',
        sizeBytes: 2048,
        mimeType: 'text/plain',
        hash: 'def456',
        accountId: 'acc-1',
        driveFileId: 'drv-2',
        folderId: '1:/Target',
        isTrashed: false,
        createdAt: now,
        updatedAt: now,
      },
    ]).run();
  }

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    if (previousIndexedDb === undefined) {
      delete (globalThis as { indexedDB?: IDBFactory }).indexedDB;
    } else {
      Object.defineProperty(globalThis, 'indexedDB', {
        value: previousIndexedDb,
        configurable: true,
        writable: true,
      });
    }
    if (previousBroadcastChannel === undefined) {
      delete (globalThis as { BroadcastChannel?: typeof BroadcastChannel }).BroadcastChannel;
    } else {
      Object.defineProperty(globalThis, 'BroadcastChannel', {
        value: previousBroadcastChannel,
        configurable: true,
        writable: true,
      });
    }
  });

  it('handles every non-binary /api/* route invoked by src/client without 404 Unhandled demo endpoint', async () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const clientRoot = path.join(repoRoot, 'src', 'client');
    const routes = extractClientApiRoutes(clientRoot);
    assert.ok(routes.length >= 35, `Expected at least 35 client API routes, found ${routes.length}`);

    for (const route of routes) {
      const key = `${route.method} ${route.pattern}`;
      if (DEMO_INTERCEPTED_BINARY_ROUTES.has(key)) {
        continue;
      }

      const url = materializeRoutePath(route.pattern);
      const res = await demoFetch(url, {
        method: route.method,
        ...(route.method === 'POST' || route.method === 'PATCH'
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
            }
          : {}),
      });

      const bodyText = await res.text();
      assert.ok(
        !(res.status === 404 && bodyText.includes('Unhandled demo endpoint')),
        `Demo transport returned unhandled 404 for client route ${key} (${url}): ${bodyText}`
      );
    }
  });

  it('matches server SHARE_POOL_SLUG constant', async () => {
    const { SHARE_POOL_SLUG: SERVER_SHARE_POOL_SLUG } = await import(
      '../../src/server/storage/poolSlug.js'
    );
    assert.equal(DEMO_SHARE_POOL_SLUG, SERVER_SHARE_POOL_SLUG);
  });

  it('matches status codes and top-level payload shapes for pools, storage, placement, folders, files, move 409, trash, and external changes', async () => {
    await seedServerParityFixture();
    await resetDemoState();

    // 1. Pools GET / POST / PATCH / DELETE
    const [srvPoolsRes, demoPoolsRes] = await Promise.all([
      serverApp.request('/api/pools'),
      demoFetch('/api/pools'),
    ]);
    assert.equal(demoPoolsRes.status, srvPoolsRes.status);
    const srvPools = (await srvPoolsRes.json()) as { pools: Array<Record<string, unknown>> };
    const demoPools = (await demoPoolsRes.json()) as { pools: Array<Record<string, unknown>> };
    assertKeySuperset(demoPools, Object.keys(srvPools), 'GET /api/pools');
    assertKeySuperset(
      demoPools.pools[0],
      ['id', 'name', 'slug', 'driveFolderName', 'accountCount', 'fileCount', 'totalBytes', 'isSharePool'],
      'GET /api/pools[0]'
    );

    const [srvCreatePoolRes, demoCreatePoolRes] = await Promise.all([
      serverApp.request('/api/pools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Parity Pool' }),
      }),
      demoFetch('/api/pools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Parity Pool' }),
      }),
    ]);
    assert.equal(demoCreatePoolRes.status, srvCreatePoolRes.status);
    const srvCreatedPool = (await srvCreatePoolRes.json()) as { id: number } & Record<string, unknown>;
    const demoCreatedPool = (await demoCreatePoolRes.json()) as { id: number } & Record<string, unknown>;
    assertKeySuperset(demoCreatedPool, Object.keys(srvCreatedPool), 'POST /api/pools');

    const [srvPatchPoolRes, demoPatchPoolRes] = await Promise.all([
      serverApp.request(`/api/pools/${srvCreatedPool.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Parity Pool Renamed' }),
      }),
      demoFetch(`/api/pools/${demoCreatedPool.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Parity Pool Renamed' }),
      }),
    ]);
    assert.equal(demoPatchPoolRes.status, srvPatchPoolRes.status);
    assertKeySuperset(
      (await demoPatchPoolRes.json()) as Record<string, unknown>,
      Object.keys((await srvPatchPoolRes.json()) as Record<string, unknown>),
      'PATCH /api/pools/:id'
    );

    const [srvDeletePoolRes, demoDeletePoolRes] = await Promise.all([
      serverApp.request(`/api/pools/${srvCreatedPool.id}`, { method: 'DELETE' }),
      demoFetch(`/api/pools/${demoCreatedPool.id}`, { method: 'DELETE' }),
    ]);
    assert.equal(demoDeletePoolRes.status, srvDeletePoolRes.status);
    assertKeySuperset(
      (await demoDeletePoolRes.json()) as Record<string, unknown>,
      Object.keys((await srvDeletePoolRes.json()) as Record<string, unknown>),
      'DELETE /api/pools/:id'
    );

    // 2. Storage overview + placement batch
    const [srvStorageRes, demoStorageRes] = await Promise.all([
      serverApp.request('/api/storage/overview?poolId=1'),
      demoFetch('/api/storage/overview?poolId=1'),
    ]);
    assert.equal(demoStorageRes.status, srvStorageRes.status);
    const srvStorage = (await srvStorageRes.json()) as Record<string, unknown>;
    const demoStorage = (await demoStorageRes.json()) as Record<string, unknown>;
    assertKeySuperset(demoStorage, Object.keys(srvStorage), 'GET /api/storage/overview');

    const placementPayload = JSON.stringify({
      poolId: 1,
      items: [{ virtualPath: '/Docs/new-upload.bin', sizeBytes: 4096 }],
    });
    const [srvPlaceRes, demoPlaceRes] = await Promise.all([
      serverApp.request('/api/storage/placement/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: placementPayload,
      }),
      demoFetch('/api/storage/placement/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: placementPayload,
      }),
    ]);
    assert.equal(demoPlaceRes.status, srvPlaceRes.status);
    assertKeySuperset(
      (await demoPlaceRes.json()) as Record<string, unknown>,
      Object.keys((await srvPlaceRes.json()) as Record<string, unknown>),
      'POST /api/storage/placement/batch'
    );

    // 3. Folders GET / POST / DELETE & Files GET
    const [srvFoldersRes, demoFoldersRes] = await Promise.all([
      serverApp.request('/api/folders?poolId=1'),
      demoFetch('/api/folders?poolId=1'),
    ]);
    assert.equal(demoFoldersRes.status, srvFoldersRes.status);
    assertKeySuperset(
      (await demoFoldersRes.json()) as Record<string, unknown>,
      Object.keys((await srvFoldersRes.json()) as Record<string, unknown>),
      'GET /api/folders'
    );

    const folderBody = JSON.stringify({ poolId: 1, virtualPath: '/ParityFolder', name: 'ParityFolder' });
    const [srvCreateFolderRes, demoCreateFolderRes] = await Promise.all([
      serverApp.request('/api/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: folderBody,
      }),
      demoFetch('/api/folders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: folderBody,
      }),
    ]);
    assert.equal(demoCreateFolderRes.status, srvCreateFolderRes.status);
    assertKeySuperset(
      (await demoCreateFolderRes.json()) as Record<string, unknown>,
      Object.keys((await srvCreateFolderRes.json()) as Record<string, unknown>),
      'POST /api/folders'
    );

    const [srvDelFolderRes, demoDelFolderRes] = await Promise.all([
      serverApp.request('/api/folders?poolId=1&virtualPath=%2FParityFolder', { method: 'DELETE' }),
      demoFetch('/api/folders?poolId=1&virtualPath=%2FParityFolder', { method: 'DELETE' }),
    ]);
    assert.equal(demoDelFolderRes.status, srvDelFolderRes.status);
    assertKeySuperset(
      (await demoDelFolderRes.json()) as Record<string, unknown>,
      Object.keys((await srvDelFolderRes.json()) as Record<string, unknown>),
      'DELETE /api/folders'
    );

    const [srvFilesRes, demoFilesRes] = await Promise.all([
      serverApp.request('/api/files?poolId=1&path=/'),
      demoFetch('/api/files?poolId=1&path=/'),
    ]);
    assert.equal(demoFilesRes.status, srvFilesRes.status);
    const srvFiles = (await srvFilesRes.json()) as { files: Array<Record<string, unknown>> };
    const demoFiles = (await demoFilesRes.json()) as { files: Array<Record<string, unknown>> };
    assertKeySuperset(demoFiles, Object.keys(srvFiles), 'GET /api/files');

    // 4. Move conflict 409 parity
    const demoTargetFile = demoFiles.files.find(
      (f) => typeof f.virtualPath === 'string' && f.virtualPath.startsWith('/Documents/')
    );
    assert.ok(demoTargetFile, 'Expected seeded file under /Documents in demo pool 1');

    // Create a copy of demoTargetFile in /Projects so moving it back to /Documents conflicts
    await demoFetch('/api/items/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        poolId: 1,
        items: [{ kind: 'file', id: demoTargetFile.id }],
        targetFolderPath: '/Projects',
      }),
    });
    const demoFilesAfterCopy = (await (await demoFetch('/api/files?poolId=1&path=/')).json()) as {
      files: Array<{ id: string; virtualPath: string; name: string }>;
    };
    const copiedFile = demoFilesAfterCopy.files.find(
      (f) => f.virtualPath === `/Projects/${String(demoTargetFile.name)}`
    );
    assert.ok(copiedFile, 'Expected copied file under /Projects');

    const [srvConflictRes, demoConflictRes] = await Promise.all([
      serverApp.request('/api/items/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          poolId: 1,
          items: [{ kind: 'file', id: 'srv-file-1' }],
          targetFolderPath: '/Target',
          conflictMode: 'reject',
        }),
      }),
      demoFetch('/api/items/move', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          poolId: 1,
          items: [{ kind: 'file', id: copiedFile.id }],
          targetFolderPath: '/Documents',
          conflictMode: 'reject',
        }),
      }),
    ]);
    assert.equal(srvConflictRes.status, 409);
    assert.equal(demoConflictRes.status, 409);
    const srvConflictBody = (await srvConflictRes.json()) as Record<string, unknown>;
    const demoConflictBody = (await demoConflictRes.json()) as Record<string, unknown>;
    assertKeySuperset(demoConflictBody, Object.keys(srvConflictBody), 'POST /api/items/move 409');
    assert.equal(demoConflictBody.code, 'MOVE_CONFLICT');

    // 5. Trash -> List -> Restore -> Permanent Purge
    const clientFileKeys = [
      'id',
      'poolId',
      'virtualPath',
      'name',
      'sizeBytes',
      'mimeType',
      'accountId',
      'folderId',
      'isTrashed',
      'trashedAt',
      'createdAt',
      'updatedAt',
    ] as const;

    const [srvTrashRes, demoTrashRes] = await Promise.all([
      serverApp.request('/api/files/srv-file-1/trash', { method: 'POST' }),
      demoFetch(`/api/files/${encodeURIComponent(copiedFile.id)}/trash`, { method: 'POST' }),
    ]);
    assert.equal(demoTrashRes.status, srvTrashRes.status);
    assertKeySuperset(
      (await srvTrashRes.json()) as Record<string, unknown>,
      clientFileKeys,
      'server POST /api/files/:id/trash'
    );
    assertKeySuperset(
      (await demoTrashRes.json()) as Record<string, unknown>,
      clientFileKeys,
      'demo POST /api/files/:id/trash'
    );

    const [srvListTrashRes, demoListTrashRes] = await Promise.all([
      serverApp.request('/api/trash?poolId=1'),
      demoFetch('/api/trash?poolId=1'),
    ]);
    assert.equal(demoListTrashRes.status, srvListTrashRes.status);
    assertKeySuperset(
      (await demoListTrashRes.json()) as Record<string, unknown>,
      Object.keys((await srvListTrashRes.json()) as Record<string, unknown>),
      'GET /api/trash'
    );

    const [srvRestoreRes, demoRestoreRes] = await Promise.all([
      serverApp.request('/api/files/srv-file-1/restore', { method: 'POST' }),
      demoFetch(`/api/files/${encodeURIComponent(copiedFile.id)}/restore`, { method: 'POST' }),
    ]);
    assert.equal(demoRestoreRes.status, srvRestoreRes.status);
    assertKeySuperset(
      (await srvRestoreRes.json()) as Record<string, unknown>,
      clientFileKeys,
      'server POST /api/files/:id/restore'
    );
    assertKeySuperset(
      (await demoRestoreRes.json()) as Record<string, unknown>,
      clientFileKeys,
      'demo POST /api/files/:id/restore'
    );

    // Trash again and purge permanently
    await Promise.all([
      serverApp.request('/api/files/srv-file-1/trash', { method: 'POST' }),
      demoFetch(`/api/files/${encodeURIComponent(copiedFile.id)}/trash`, { method: 'POST' }),
    ]);
    const [srvPurgeRes, demoPurgeRes] = await Promise.all([
      serverApp.request('/api/files/srv-file-1/permanent', { method: 'DELETE' }),
      demoFetch(`/api/files/${encodeURIComponent(copiedFile.id)}/permanent`, { method: 'DELETE' }),
    ]);
    assert.equal(demoPurgeRes.status, srvPurgeRes.status);
    assertKeySuperset(
      (await srvPurgeRes.json()) as Record<string, unknown>,
      clientFileKeys,
      'server DELETE /api/files/:id/permanent'
    );
    assertKeySuperset(
      (await demoPurgeRes.json()) as Record<string, unknown>,
      clientFileKeys,
      'demo DELETE /api/files/:id/permanent'
    );
  });

  it('streams NDJSON rebalance events and handles share inspect/validate/execute and external changes', async () => {
    await seedServerParityFixture();
    await resetDemoState();

    // Rebalance NDJSON stream in demo
    const demoFilesBody = (await (await demoFetch('/api/files?poolId=1&path=/')).json()) as {
      files: Array<{ id: string; accountId: string; sizeBytes: number }>;
    };
    const demoStorageBody = (await (await demoFetch('/api/storage/overview?poolId=1')).json()) as {
      accounts: Array<{ id: string; isDisabled?: boolean; headroomBytes: number }>;
    };
    const demoAccountsBody = (await (await demoFetch('/api/accounts/pool?poolId=1')).json()) as {
      accounts: Array<{ accountId: string; authorized: boolean; isDisabled?: boolean }>;
    };
    const authorizedIds = new Set(
      demoAccountsBody.accounts.filter((a) => a.authorized && !a.isDisabled).map((a) => a.accountId)
    );
    const movableFile = demoFilesBody.files[0];
    const targetAccount = demoStorageBody.accounts.find(
      (a) =>
        a.id !== movableFile.accountId &&
        authorizedIds.has(a.id) &&
        !a.isDisabled &&
        a.headroomBytes >= movableFile.sizeBytes
    );
    assert.ok(movableFile && targetAccount, 'Expected movable demo file and target account');

    const streamRes = await demoFetch('/api/sync/rebalance/batch/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileIds: [movableFile.id],
        targetAccountId: targetAccount.id,
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /ndjson/i);
    assert.ok(streamRes.body);

    const events: AccountMoveProgressEvent[] = [];
    await readNdjsonEvents(streamRes.body, (ev) => events.push(ev));
    assert.equal(events[0]?.type, 'start');
    assert.ok(events.some((e) => e.type === 'file_start'));
    assert.ok(events.some((e) => e.type === 'file_done'));
    assert.equal(events[events.length - 1]?.type, 'complete');

    // Share inspect / validate / execute / links (comparing inspect & validate keys against server)
    const shareItem = [{ kind: 'file' as const, id: movableFile.id }];
    const [srvInspectRes, demoInspectRes] = await Promise.all([
      serverApp.request('/api/share/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourcePoolId: 1,
          items: [{ kind: 'file', id: 'srv-file-2' }],
        }),
      }),
      demoFetch('/api/share/inspect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePoolId: 1, items: shareItem }),
      }),
    ]);
    assert.equal(demoInspectRes.status, srvInspectRes.status);
    const srvInspectBody = (await srvInspectRes.json()) as Record<string, unknown>;
    const inspectBody = (await demoInspectRes.json()) as {
      sharePoolExists: boolean;
      emptyAccounts: Array<{ id: string }>;
      totalBytes: number;
      fileCount: number;
    } & Record<string, unknown>;
    assertKeySuperset(inspectBody, Object.keys(srvInspectBody), 'POST /api/share/inspect');

    const selectedAccountIds = inspectBody.emptyAccounts.slice(0, 1).map((a) => a.id);
    const [srvInvalidValidateRes, demoInvalidValidateRes] = await Promise.all([
      serverApp.request('/api/share/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourcePoolId: 1,
          items: [{ kind: 'file', id: 'srv-file-2' }],
          selectedAccountIds: [],
        }),
      }),
      demoFetch('/api/share/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcePoolId: 1, items: shareItem, selectedAccountIds: [] }),
      }),
    ]);
    assert.equal(demoInvalidValidateRes.status, srvInvalidValidateRes.status);
    const srvInvalidValidateBody = (await srvInvalidValidateRes.json()) as Record<string, unknown>;
    const demoInvalidValidateBody = (await demoInvalidValidateRes.json()) as Record<string, unknown>;
    assertKeySuperset(
      demoInvalidValidateBody,
      Object.keys(srvInvalidValidateBody),
      'POST /api/share/validate (invalid)'
    );

    const demoValidateRes = await demoFetch('/api/share/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePoolId: 1, items: shareItem, selectedAccountIds }),
    });
    assert.equal(demoValidateRes.status, 200);
    const validateBody = (await demoValidateRes.json()) as Record<string, unknown>;
    assertKeySuperset(
      validateBody,
      ['valid', 'totalAvailableHeadroomBytes', 'requiredBytes', 'accountAllocations'],
      'POST /api/share/validate (valid)'
    );

    assert.ok(selectedAccountIds.length > 0, 'Expected at least one empty account in demo share inspect');
    assert.equal(validateBody.valid, true, 'Expected demo share validate to succeed for selected empty account');

    const executeRes = await demoFetch('/api/share/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePoolId: 1, items: shareItem, selectedAccountIds }),
    });
    assert.equal(executeRes.status, 200);
    const executeBody = (await executeRes.json()) as Record<string, unknown>;
    assertKeySuperset(
      executeBody,
      ['sharePoolId', 'batchFolderName', 'links'],
      'POST /api/share/execute'
    );

    const [srvLinksRes, demoLinksRes] = await Promise.all([
      serverApp.request('/api/share/links'),
      demoFetch(`/api/share/links?poolId=${String(executeBody.sharePoolId)}`),
    ]);
    assert.equal(demoLinksRes.status, srvLinksRes.status);
    assertKeySuperset(
      (await demoLinksRes.json()) as Record<string, unknown>,
      Object.keys((await srvLinksRes.json()) as Record<string, unknown>),
      'GET /api/share/links'
    );

    // External changes report shape
    const extRes = await demoFetch(
      `/api/sync/external-changes/${encodeURIComponent(targetAccount.id)}`
    );
    assert.equal(extRes.status, 200);
    const extBody = (await extRes.json()) as Record<string, unknown>;
    assertKeySuperset(
      extBody,
      ['accountId', 'poolFolderName', 'scannedFiles', 'conflicts', 'unindexed', 'modified', 'overCeiling', 'missingRemote'],
      'GET /api/sync/external-changes/:accountId'
    );
  });
});
