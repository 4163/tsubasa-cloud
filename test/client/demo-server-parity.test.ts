import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDemoFetch, resetDemoState, runDemoUpload } from '../../src/client/demo/index.js';
import { SHARE_POOL_SLUG as DEMO_SHARE_POOL_SLUG } from '../../src/client/demo/handlers/index.js';
import { loadDemoState, runStoreMutation } from '../../src/client/demo/db.js';
import {
  computeLowestCommonParentDir,
  formatCompactLocalTimestamp,
  isDescendantPath,
  splitFileNameExtension,
} from '../../src/client/demo/pathHelpers.js';
import { simulateDemoBatchPlacement } from '../../src/client/demo/placement.js';
import { computeTransferStatsByAccount } from '../../src/client/demo/quota.js';
import { allocateUniquePath } from '../../src/client/demo/handlers/shared.js';
import { ROLLING_WINDOW_MS, SAFETY_BUFFER_BYTES } from '../../src/shared/storageLimits.js';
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
      '../../src/shared/poolSlug.js'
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

  it('enforces V1 conflict resolution guards, copy naming, quota accounting, batch validation, and V5 eject-all conflict preservation', async () => {
    await resetDemoState();

    const stateBefore = await loadDemoState();
    const acc1 = stateBefore.accounts.find((a) => a.id === 'demo-acc-1');
    const acc4 = stateBefore.accounts.find((a) => a.id === 'demo-acc-4');
    const q1File = stateBefore.files.find(
      (f) => f.poolId === 1 && !f.isTrashed && f.virtualPath === '/Documents/Q1-Expenses.xlsx'
    );
    assert.ok(acc1 && acc4 && q1File, 'Expected seeded demo accounts and Q1-Expenses.xlsx');

    const conflictDriveId = 'demo-drive-v1-conflict';
    const cleanUnindexedDriveId = 'demo-drive-v1-clean';
    const uncollidedDriveId = 'demo-drive-v1-uncollided';
    const batchDriveId = 'demo-drive-v1-batch';
    const conflictBytes = 5_000_000;
    const uncollidedBytes = 1_234_567;

    const existingDisc = stateBefore.discrepancies.find((d) => d.accountId === acc4.id);
    assert.ok(existingDisc, 'Expected seeded discrepancy report on demo-acc-4');

    await runStoreMutation(['discrepancies'], (tx) => {
      tx.objectStore('discrepancies').put({
        ...existingDisc,
        unindexed: [
          ...existingDisc.unindexed,
          {
            driveFileId: conflictDriveId,
            name: 'Q1-Expenses.xlsx',
            virtualPath: '/Documents/Q1-Expenses.xlsx',
            sizeBytes: conflictBytes,
            mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            hash: 'conflict-hash-1',
            accountId: acc4.id,
            discrepancyType: 'unindexed',
          },
          {
            driveFileId: cleanUnindexedDriveId,
            name: 'clean-external.txt',
            virtualPath: '/Documents/clean-external.txt',
            sizeBytes: 1024,
            mimeType: 'text/plain',
            hash: 'clean-hash-1',
            accountId: acc4.id,
            discrepancyType: 'unindexed',
          },
        ],
      });
    });

    // V5: eject-all removes only classified unindexed/modified items and leaves classified conflicts intact
    const ejectRes = await demoFetch('/api/sync/resolve/eject-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: acc4.id }),
    });
    assert.equal(ejectRes.status, 200);
    const ejectBody = (await ejectRes.json()) as { ejectedCount: number };
    assert.ok(ejectBody.ejectedCount >= 2, 'Expected non-conflict unindexed/modified items to be ejected');

    const extAfterEject = (await (
      await demoFetch(`/api/sync/external-changes/${encodeURIComponent(acc4.id)}`)
    ).json()) as {
      conflicts: Array<{ driveFileId: string }>;
      unindexed: Array<{ driveFileId: string }>;
      modified: Array<{ driveFileId: string }>;
    };
    assert.equal(extAfterEject.unindexed.length, 0);
    assert.equal(extAfterEject.modified.length, 0);
    assert.ok(
      extAfterEject.conflicts.some((c) => c.driveFileId === conflictDriveId),
      'V5: classified conflict must survive eject-all'
    );

    // V1: replacedDriveFileId mismatch must return 409 ITEM_EXISTS even when expectedTarget is omitted and never strip item
    const mismatchRes = await demoFetch('/api/sync/resolve/conflict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: acc4.id,
        driveFileId: conflictDriveId,
        resolution: 'replace_existing',
        targetVirtualPath: '/Documents/Q1-Expenses.xlsx',
        replacedDriveFileId: 'stale-drive-id-mismatch',
      }),
    });
    assert.equal(mismatchRes.status, 409);
    const mismatchBody = (await mismatchRes.json()) as { code?: string };
    assert.equal(mismatchBody.code, 'ITEM_EXISTS');

    const extAfterMismatch = (await (
      await demoFetch(`/api/sync/external-changes/${encodeURIComponent(acc4.id)}`)
    ).json()) as { conflicts: Array<{ driveFileId: string }> };
    assert.ok(
      extAfterMismatch.conflicts.some((c) => c.driveFileId === conflictDriveId),
      'V1: 409 conflict mismatch must not strip discrepancy entry'
    );

    // V1: valid replace_existing returns replacedDriveFileId and updates both accounts' quota
    const replaceRes = await demoFetch('/api/sync/resolve/conflict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: acc4.id,
        driveFileId: conflictDriveId,
        resolution: 'replace_existing',
        targetVirtualPath: '/Documents/Q1-Expenses.xlsx',
        expectedTarget: {
          source: 'indexed',
          fileId: q1File.id,
          accountId: q1File.accountId,
          driveFileId: q1File.driveFileId,
        },
      }),
    });
    assert.equal(replaceRes.status, 200);
    const replaceBody = (await replaceRes.json()) as {
      replacedDriveFileId?: string;
      virtualPath?: string;
    };
    assert.equal(replaceBody.replacedDriveFileId, q1File.driveFileId);
    assert.equal(replaceBody.virtualPath, '/Documents/Q1-Expenses.xlsx');

    const stateAfterReplace = await loadDemoState();
    const acc1After = stateAfterReplace.accounts.find((a) => a.id === acc1.id)!;
    const acc4After = stateAfterReplace.accounts.find((a) => a.id === acc4.id)!;
    assert.equal(acc1After.quotaUsedBytes, Math.max(0, acc1.quotaUsedBytes - q1File.sizeBytes));
    assert.equal(acc4After.quotaUsedBytes, Math.min(acc4.quotaLimitBytes, acc4.quotaUsedBytes + conflictBytes));
    assert.equal(
      stateAfterReplace.files.filter((f) => f.driveFileId === conflictDriveId && f.accountId === acc4.id).length,
      1
    );

    // V1: unindexed item no longer colliding must still enforce stale expectedTarget 409 and index on keep_both with (copy) naming
    const discNow = stateAfterReplace.discrepancies.find((d) => d.accountId === acc4.id)!;
    await runStoreMutation(['discrepancies'], (tx) => {
      tx.objectStore('discrepancies').put({
        ...discNow,
        unindexed: [
          ...discNow.unindexed,
          {
            driveFileId: uncollidedDriveId,
            name: 'orphan-note.txt',
            virtualPath: '/Documents/orphan-note.txt',
            sizeBytes: uncollidedBytes,
            mimeType: 'text/plain',
            hash: 'orphan-hash',
            accountId: acc4.id,
            discrepancyType: 'unindexed',
          },
          {
            driveFileId: batchDriveId,
            name: 'Meeting-Notes.md',
            virtualPath: '/Documents/Meeting-Notes.md',
            sizeBytes: 2048,
            mimeType: 'text/markdown',
            hash: 'batch-hash',
            accountId: acc4.id,
            discrepancyType: 'unindexed',
          },
        ],
      });
    });

    const staleTargetRes = await demoFetch('/api/sync/resolve/conflict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: acc4.id,
        driveFileId: uncollidedDriveId,
        resolution: 'replace_existing',
        targetVirtualPath: '/Documents/orphan-note.txt',
        expectedTarget: {
          source: 'indexed',
          fileId: 'nonexistent-file-id',
          accountId: acc1.id,
          driveFileId: 'nonexistent-drive-id',
        },
      }),
    });
    assert.equal(staleTargetRes.status, 409);
    assert.equal(((await staleTargetRes.json()) as { code?: string }).code, 'ITEM_EXISTS');

    const keepBothRes = await demoFetch('/api/sync/resolve/conflict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: acc4.id,
        driveFileId: uncollidedDriveId,
        resolution: 'keep_both',
      }),
    });
    assert.equal(keepBothRes.status, 200);
    const keepBothBody = (await keepBothRes.json()) as { virtualPath?: string };
    assert.equal(keepBothBody.virtualPath, '/Documents/orphan-note (copy).txt');

    const stateAfterKeepBoth = await loadDemoState();
    assert.ok(
      stateAfterKeepBoth.files.some(
        (f) => f.driveFileId === uncollidedDriveId && f.virtualPath === '/Documents/orphan-note (copy).txt'
      ),
      'V1: keep_both must index non-colliding item with (copy) suffix'
    );
    const acc4AfterKeepBoth = stateAfterKeepBoth.accounts.find((a) => a.id === acc4.id)!;
    assert.equal(
      acc4AfterKeepBoth.quotaUsedBytes,
      Math.min(acc4After.quotaLimitBytes, acc4After.quotaUsedBytes + uncollidedBytes)
    );

    // V1: batch conflict resolution validates missing account upfront and returns virtualPath on keep_both
    const missingBatchRes = await demoFetch('/api/sync/resolve/conflicts-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: 'missing-account-id',
        items: [{ driveFileId: batchDriveId }],
        resolution: 'keep_both',
      }),
    });
    assert.equal(missingBatchRes.status, 404);

    const validBatchRes = await demoFetch('/api/sync/resolve/conflicts-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountId: acc4.id,
        items: [{ driveFileId: batchDriveId }],
        resolution: 'keep_both',
      }),
    });
    assert.equal(validBatchRes.status, 200);
    const validBatchBody = (await validBatchRes.json()) as {
      resolvedCount: number;
      failedCount: number;
      results: Array<{ driveFileId: string; success: boolean; virtualPath?: string }>;
    };
    assert.equal(validBatchBody.resolvedCount, 1);
    assert.equal(validBatchBody.failedCount, 0);
    assert.equal(validBatchBody.results[0]?.virtualPath, '/Documents/Meeting-Notes (copy).md');
  });

  it('matches V2 pool slug validation error codes and reserved-name slug derivation against server', async () => {
    await seedServerParityFixture();
    await resetDemoState();

    const invalidCases = [
      { slug: 'share', expectedCode: 'RESERVED_POOL_SLUG' },
      { slug: 'all', expectedCode: 'RESERVED_POOL_SLUG' },
      { slug: '1234', expectedCode: 'INVALID_POOL_SLUG' },
      { slug: 'a', expectedCode: 'INVALID_POOL_SLUG' },
    ] as const;

    for (const tc of invalidCases) {
      const [srvRes, demoRes] = await Promise.all([
        serverApp.request('/api/pools', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Slug Test', slug: tc.slug }),
        }),
        demoFetch('/api/pools', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Slug Test', slug: tc.slug }),
        }),
      ]);
      assert.equal(srvRes.status, 400);
      assert.equal(demoRes.status, 400);
      const srvBody = (await srvRes.json()) as { code?: string };
      const demoBody = (await demoRes.json()) as { code?: string };
      assert.equal(srvBody.code, tc.expectedCode);
      assert.equal(demoBody.code, tc.expectedCode);
    }

    const [srvDerivedRes, demoDerivedRes] = await Promise.all([
      serverApp.request('/api/pools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Share' }),
      }),
      demoFetch('/api/pools', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Share' }),
      }),
    ]);
    assert.equal(srvDerivedRes.status, 201);
    assert.equal(demoDerivedRes.status, 201);
    const srvDerived = (await srvDerivedRes.json()) as { slug: string };
    const demoDerived = (await demoDerivedRes.json()) as { slug: string };
    assert.equal(demoDerived.slug, srvDerived.slug);
    assert.equal(demoDerived.slug, 'pool-share');
  });

  it('guards V3 concurrent rebalance locks, stream cancellation, and reset generation drift during uploads and streams', async () => {
    await resetDemoState();

    const state = await loadDemoState();
    const acc1Files = state.files.filter((f) => f.poolId === 1 && !f.isTrashed && f.accountId === 'demo-acc-1');
    assert.ok(acc1Files.length >= 2, 'Expected at least 2 active files on demo-acc-1');

    // Concurrent prepareDemoRebalanceBatch must serialize via write lock so the second caller gets 409 ACCOUNT_BUSY
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const [resA, resB] = await Promise.all([
      demoFetch('/api/sync/rebalance/batch/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIds: [acc1Files[0].id], targetAccountId: 'demo-acc-2' }),
        signal: controllerA.signal,
      }),
      demoFetch('/api/sync/rebalance/batch/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileIds: [acc1Files[1].id], targetAccountId: 'demo-acc-2' }),
        signal: controllerB.signal,
      }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], 'Expected one stream to succeed (200) and concurrent duplicate to fail (409)');

    const winnerRes = resA.status === 200 ? resA : resB;
    const winnerController = resA.status === 200 ? controllerA : controllerB;
    const loserRes = resA.status === 409 ? resA : resB;
    const loserBody = (await loserRes.json()) as { code?: string };
    assert.equal(loserBody.code, 'ACCOUNT_BUSY');

    // Cancel the winning stream via AbortSignal and verify accounts are released for subsequent rebalances
    winnerController.abort();
    await winnerRes.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 40));

    const followUpRes = await demoFetch('/api/sync/rebalance/file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileId: acc1Files[0].id, targetAccountId: 'demo-acc-2' }),
    });
    assert.equal(followUpRes.status, 200, 'Account lock must be released after stream abort/cancel');

    // Reset during in-flight upload must abort cleanly without writing stale data into fresh DB
    await resetDemoState();
    const uploadPromise = runDemoUpload({
      poolId: 1,
      virtualPath: '/Documents/stale-after-reset.bin',
      sizeBytes: 512 * 1024,
      mimeType: 'application/octet-stream',
      conflictMode: 'reject',
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    await resetDemoState();
    const uploadResult = await uploadPromise;
    assert.equal(uploadResult.ok, false);
    assert.equal('aborted' in uploadResult ? uploadResult.aborted : false, true);

    const stateAfterReset = await loadDemoState();
    assert.equal(
      stateAfterReset.files.some((f) => f.virtualPath === '/Documents/stale-after-reset.bin'),
      false,
      'Stale upload must not commit after resetDemoState'
    );
  });

  it('enforces V4 atomic folder move staging and ancestor-file collision checks across move, copy, createFolder, upload, and restore', async () => {
    await resetDemoState();

    // Stage a folder move where file 1 is clean and file 2 collides with an existing destination folder
    const uploadA = await runDemoUpload({
      poolId: 1,
      virtualPath: '/StageSrc/a-clean.txt',
      sizeBytes: 128,
      mimeType: 'text/plain',
      conflictMode: 'reject',
    });
    assert.equal(uploadA.ok, true);
    const uploadZ = await runDemoUpload({
      poolId: 1,
      virtualPath: '/StageSrc/z-collide.txt',
      sizeBytes: 128,
      mimeType: 'text/plain',
      conflictMode: 'reject',
    });
    assert.equal(uploadZ.ok, true);

    const createCollisionFolderRes = await demoFetch('/api/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        poolId: 1,
        virtualPath: '/StageDst/StageSrc/z-collide.txt',
        name: 'z-collide.txt',
      }),
    });
    assert.equal(createCollisionFolderRes.status, 201);

    const moveRes = await demoFetch('/api/items/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        poolId: 1,
        items: [{ kind: 'folder', id: '1:/StageSrc' }],
        targetFolderPath: '/StageDst',
        conflictMode: 'overwrite',
      }),
    });
    assert.equal(moveRes.status, 200);
    const moveBody = (await moveRes.json()) as Array<{ success: boolean }>;
    assert.equal(moveBody[0]?.success, false);

    const stateAfterFailedFolderMove = await loadDemoState();
    assert.ok(
      stateAfterFailedFolderMove.files.some((f) => f.virtualPath === '/StageSrc/a-clean.txt'),
      'V4: failed folder move must not commit earlier staged child file moves'
    );
    assert.equal(
      stateAfterFailedFolderMove.files.some((f) => f.virtualPath === '/StageDst/StageSrc/a-clean.txt'),
      false,
      'V4: failed folder move must not leak child file to destination'
    );

    // Ancestor-file collision guard across all 5 entry points
    const blockerUpload = await runDemoUpload({
      poolId: 1,
      virtualPath: '/blocker-file',
      sizeBytes: 64,
      mimeType: 'text/plain',
      conflictMode: 'reject',
    });
    assert.equal(blockerUpload.ok, true);

    const createUnderFileRes = await demoFetch('/api/folders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ poolId: 1, virtualPath: '/blocker-file/child', name: 'child' }),
    });
    assert.equal(createUnderFileRes.status, 409);
    assert.equal(((await createUnderFileRes.json()) as { code?: string }).code, 'ITEM_EXISTS');

    const moveUnderFileRes = await demoFetch('/api/items/move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        poolId: 1,
        items: [{ kind: 'file', id: '/StageSrc/a-clean.txt' }],
        targetFolderPath: '/blocker-file/sub',
        conflictMode: 'reject',
      }),
    });
    assert.equal(moveUnderFileRes.status, 409);
    assert.equal(((await moveUnderFileRes.json()) as { code?: string }).code, 'ITEM_EXISTS');

    const copyUnderFileRes = await demoFetch('/api/items/copy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        poolId: 1,
        items: [{ kind: 'file', id: '/StageSrc/a-clean.txt' }],
        targetFolderPath: '/blocker-file/sub',
      }),
    });
    assert.equal(copyUnderFileRes.status, 409);
    assert.equal(((await copyUnderFileRes.json()) as { code?: string }).code, 'ITEM_EXISTS');

    const uploadUnderFileRes = await runDemoUpload({
      poolId: 1,
      virtualPath: '/blocker-file/sub/doc.txt',
      sizeBytes: 32,
      mimeType: 'text/plain',
      conflictMode: 'reject',
    });
    assert.equal(uploadUnderFileRes.ok, false);

    // Trash a file in /restore-dir, remove /restore-dir, place a file at /restore-dir, then attempt restore
    const restoreSetup = await runDemoUpload({
      poolId: 1,
      virtualPath: '/restore-dir/nested.txt',
      sizeBytes: 32,
      mimeType: 'text/plain',
      conflictMode: 'reject',
    });
    assert.equal(restoreSetup.ok, true);
    const delDirRes = await demoFetch('/api/folders?poolId=1&virtualPath=%2Frestore-dir', {
      method: 'DELETE',
    });
    assert.equal(delDirRes.status, 200);
    const replaceDirWithFile = await runDemoUpload({
      poolId: 1,
      virtualPath: '/restore-dir',
      sizeBytes: 32,
      mimeType: 'text/plain',
      conflictMode: 'reject',
    });
    assert.equal(replaceDirWithFile.ok, true);

    const stateBeforeRestore = await loadDemoState();
    const trashedNested = stateBeforeRestore.files.find(
      (f) => f.poolId === 1 && f.isTrashed && f.virtualPath === '/restore-dir/nested.txt'
    );
    assert.ok(trashedNested, 'Expected trashed nested file');

    const restoreBlockedRes = await demoFetch(
      `/api/files/${encodeURIComponent(trashedNested.id)}/restore`,
      { method: 'POST' }
    );
    assert.equal(restoreBlockedRes.status, 409);
    assert.equal(((await restoreBlockedRes.json()) as { code?: string }).code, 'ITEM_EXISTS');
  });

  it('aligns V6 batch placement decisions by input index and evacuates duplicate-path files on account removal', async () => {
    await resetDemoState();

    const candidates = [
      {
        id: 'cand-small',
        email: 'small@example.com',
        headroomBytes: 2_000,
        transferStats: {
          accountId: 'cand-small',
          rollingWindowMs: ROLLING_WINDOW_MS,
          uploadedBytes24h: 0,
          remainingUploadBytes24h: 100_000,
          dailyUploadLimitBytes: 100_000,
          isUploadRateLimited: false,
          downloadedBytes24h: 0,
          oldestTransferTimestamp: null,
          latestTransferTimestamp: null,
          nextResetMs: null,
          fullResetMs: null,
          nextExpiringBytes: null,
          activeTransferCount24h: 0,
        },
        isOverCeiling: false,
      },
      {
        id: 'cand-large',
        email: 'large@example.com',
        headroomBytes: 6_000,
        transferStats: {
          accountId: 'cand-large',
          rollingWindowMs: ROLLING_WINDOW_MS,
          uploadedBytes24h: 0,
          remainingUploadBytes24h: 100_000,
          dailyUploadLimitBytes: 100_000,
          isUploadRateLimited: false,
          downloadedBytes24h: 0,
          oldestTransferTimestamp: null,
          latestTransferTimestamp: null,
          nextResetMs: null,
          fullResetMs: null,
          nextExpiringBytes: null,
          activeTransferCount24h: 0,
        },
        isOverCeiling: false,
      },
    ];

    const plan = simulateDemoBatchPlacement(
      [
        { virtualPath: '/root-file.bin', sizeBytes: 100 },
        { virtualPath: '/dup/same.bin', sizeBytes: 5_000 },
        { virtualPath: '/dup/same.bin', sizeBytes: 1_500 },
      ],
      candidates
    );
    assert.equal(plan.decisionByInputIndex.length, 3);
    assert.equal(plan.decisionByInputIndex[0]?.virtualPath, '/root-file.bin');
    assert.equal(plan.decisionByInputIndex[1]?.accountId, 'cand-large');
    assert.equal(plan.decisionByInputIndex[1]?.sizeBytes, 5_000);
    assert.equal(plan.decisionByInputIndex[2]?.accountId, 'cand-small');
    assert.equal(plan.decisionByInputIndex[2]?.sizeBytes, 1_500);

    // End-to-end handleRemoveAccount with active + trashed files sharing the exact same virtualPath
    const nowIso = new Date().toISOString();
    await runStoreMutation(['files'], (tx) => {
      tx.objectStore('files').put({
        id: 'dup-evac-active',
        poolId: 1,
        virtualPath: '/Reading/evac-dup.bin',
        name: 'evac-dup.bin',
        sizeBytes: 1024,
        mimeType: 'application/octet-stream',
        hash: null,
        accountId: 'demo-acc-5',
        driveFileId: 'drv-evac-active',
        folderId: '1:/Reading',
        isTrashed: false,
        trashedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      tx.objectStore('files').put({
        id: 'dup-evac-trashed',
        poolId: 1,
        virtualPath: '/Reading/evac-dup.bin',
        name: 'evac-dup.bin',
        sizeBytes: 2048,
        mimeType: 'application/octet-stream',
        hash: null,
        accountId: 'demo-acc-5',
        driveFileId: 'drv-evac-trashed',
        folderId: '1:/Reading',
        isTrashed: true,
        trashedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });

    const removeRes = await demoFetch('/api/accounts/demo-acc-5', { method: 'DELETE' });
    assert.equal(removeRes.status, 200);
    const stateAfterRemove = await loadDemoState();
    const movedActive = stateAfterRemove.files.find((f) => f.id === 'dup-evac-active');
    const movedTrashed = stateAfterRemove.files.find((f) => f.id === 'dup-evac-trashed');
    assert.ok(movedActive && movedActive.accountId !== 'demo-acc-5');
    assert.ok(movedTrashed && movedTrashed.accountId !== 'demo-acc-5');
  });

  it('enforces V7 copy counter numbering, upload validation, folder collision, keep_both numbering, and replace size credit', async () => {
    await resetDemoState();

    // allocateUniquePath copy sequence must be base -> (copy) -> (copy 2) -> (copy 3)
    const taken = new Set<string>(['/doc.txt']);
    const firstCopy = allocateUniquePath({
      targetDir: '/',
      baseName: 'doc.txt',
      kind: 'file',
      style: 'copy',
      isTaken: (p) => taken.has(p),
    });
    assert.equal(firstCopy, '/doc (copy).txt');
    taken.add(firstCopy);
    const secondCopy = allocateUniquePath({
      targetDir: '/',
      baseName: 'doc.txt',
      kind: 'file',
      style: 'copy',
      isTaken: (p) => taken.has(p),
    });
    assert.equal(secondCopy, '/doc (copy 2).txt');

    // runDemoUpload validates path segments
    const invalidSeg = await runDemoUpload({
      poolId: 1,
      virtualPath: '/Documents/../escape.txt',
      sizeBytes: 10,
      mimeType: 'text/plain',
      conflictMode: 'reject',
    });
    assert.equal(invalidSeg.ok, false);

    // runDemoUpload rejects file-vs-folder collision in reject & replace modes, and uses (1) in keep_both
    const folderReject = await runDemoUpload({
      poolId: 1,
      virtualPath: '/Documents',
      sizeBytes: 10,
      mimeType: 'text/plain',
      conflictMode: 'reject',
    });
    assert.equal(folderReject.ok, false);

    const folderReplace = await runDemoUpload({
      poolId: 1,
      virtualPath: '/Documents',
      sizeBytes: 10,
      mimeType: 'text/plain',
      conflictMode: 'replace',
    });
    assert.equal(folderReplace.ok, false);

    const fileKeepBoth = await runDemoUpload({
      poolId: 1,
      virtualPath: '/Documents/Meeting-Notes.md',
      sizeBytes: 32,
      mimeType: 'text/markdown',
      conflictMode: 'keep_both',
    });
    assert.equal(fileKeepBoth.ok, true);
    const stateAfterKeepBoth = await loadDemoState();
    assert.ok(
      stateAfterKeepBoth.files.some((f) => f.virtualPath === '/Documents/Meeting-Notes (1).md'),
      'V7: upload keep_both must start at (1) matching allocateKeepBothUploadPath'
    );

    // Pre-flight replace credit: tighten demo-acc-5 so replacement only fits with replaced file credit
    const targetFile = stateAfterKeepBoth.files.find((f) => f.accountId === 'demo-acc-5' && !f.isTrashed)!;
    const acc5 = stateAfterKeepBoth.accounts.find((a) => a.id === 'demo-acc-5')!;
    const usable = acc5.quotaLimitBytes - SAFETY_BUFFER_BYTES;
    const tightQuotaUsed = usable - 1_000;
    await runStoreMutation(['accounts'], (tx) => {
      tx.objectStore('accounts').put({ ...acc5, quotaUsedBytes: tightQuotaUsed });
    });

    const replacementSize = targetFile.sizeBytes + 500;
    const replaceUpload = await runDemoUpload({
      poolId: 1,
      virtualPath: targetFile.virtualPath,
      sizeBytes: replacementSize,
      mimeType: targetFile.mimeType,
      accountId: acc5.id,
      conflictMode: 'replace',
    });
    assert.equal(
      replaceUpload.ok,
      true,
      'V7: replace upload must credit replaced file size during pre-flight placement validation'
    );
  });

  it('verifies V19 shared pathHelpers, BigInt share batch collision, and V18 restore/windowStart boundaries', async () => {
    await resetDemoState();

    // V19 pure helpers
    assert.equal(computeLowestCommonParentDir(['/a/b/c.txt', '/a/b/d/e.txt']), '/a/b');
    assert.equal(computeLowestCommonParentDir(['/x/1.txt', '/y/2.txt']), '/');
    assert.equal(isDescendantPath('/a/b/c', '/a'), true);
    assert.equal(isDescendantPath('/ab/c', '/a'), false);
    assert.deepEqual(splitFileNameExtension('archive.tar.gz'), { stem: 'archive.tar', ext: '.gz' });
    assert.deepEqual(splitFileNameExtension('.env'), { stem: '.env', ext: '' });
    assert.match(formatCompactLocalTimestamp(new Date(2026, 11, 21, 8, 5, 9, 7)), /^20261221080509007$/);

    // V18 exact windowStart boundary (<= excluded, > included)
    const nowMs = 1_750_000_000_000;
    const boundaryStats = computeTransferStatsByAccount(
      ['acc-boundary'],
      [
        {
          id: 'at-edge',
          accountId: 'acc-boundary',
          transferType: 'upload',
          byteCount: 5_000,
          timestamp: nowMs - ROLLING_WINDOW_MS,
        },
        {
          id: 'inside-window',
          accountId: 'acc-boundary',
          transferType: 'upload',
          byteCount: 3_000,
          timestamp: nowMs - ROLLING_WINDOW_MS + 1,
        },
      ],
      nowMs
    );
    assert.equal(boundaryStats.get('acc-boundary')?.uploadedBytes24h, 3_000);

    // V18 repeated .trashed- suffix stripping on restore
    const nowIso = new Date().toISOString();
    await runStoreMutation(['files'], (tx) => {
      tx.objectStore('files').put({
        id: 'multi-trashed-id',
        poolId: 1,
        virtualPath: '/Documents/report.pdf.trashed-111-abc123.trashed-222-def456',
        name: 'report.pdf.trashed-111-abc123.trashed-222-def456',
        sizeBytes: 512,
        mimeType: 'application/pdf',
        hash: null,
        accountId: 'demo-acc-1',
        driveFileId: 'drv-multi-trashed',
        folderId: '1:/Documents',
        isTrashed: true,
        trashedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });
    const restoreMultiRes = await demoFetch('/api/files/multi-trashed-id/restore', { method: 'POST' });
    assert.equal(restoreMultiRes.status, 200);
    const restoredMulti = (await restoreMultiRes.json()) as { virtualPath: string; name: string };
    assert.equal(restoredMulti.virtualPath, '/Documents/report.pdf');
    assert.equal(restoredMulti.name, 'report.pdf');

    // V19 BigInt share batch collision increment (> Number.MAX_SAFE_INTEGER 17-digit timestamp)
    const state = await loadDemoState();
    const targetFile = state.files.find((f) => f.poolId === 1 && !f.isTrashed)!;
    const inspectRes = await demoFetch('/api/share/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourcePoolId: 1, items: [{ kind: 'file', id: targetFile.id }] }),
    });
    assert.equal(inspectRes.status, 200);
    const inspectBody = (await inspectRes.json()) as { emptyAccounts: Array<{ id: string }> };
    const selectedAccountIds = inspectBody.emptyAccounts.slice(0, 1).map((a) => a.id);
    assert.ok(selectedAccountIds.length === 1);

    // Execute two shares back-to-back and verify 17-digit BigInt-safe distinct batch folder names
    const share1Res = await demoFetch('/api/share/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourcePoolId: 1,
        items: [{ kind: 'file', id: targetFile.id }],
        selectedAccountIds,
      }),
    });
    assert.equal(share1Res.status, 200);
    const share1 = (await share1Res.json()) as { sharePoolId: number; batchFolderName: string };
    assert.match(share1.batchFolderName, /^\d{17}$/);

    // Occupy the next 200ms of timestamps in shareLinks so generateShareBatchName must increment via BigInt
    const baseMs = Date.now();
    await runStoreMutation(['shareLinks'], (tx) => {
      const store = tx.objectStore('shareLinks');
      for (let offset = -5; offset <= 200; offset++) {
        const tsName = formatCompactLocalTimestamp(new Date(baseMs + offset));
        store.put({
          id: `slink-collide-${offset}`,
          poolId: share1.sharePoolId,
          batchFolderName: tsName,
          accountId: selectedAccountIds[0],
          driveFolderId: `drv-col-${offset}`,
          webViewLink: `https://drive.google.com/drive/folders/drv-col-${offset}`,
          filesCount: 0,
          bytesAllocated: 0,
        });
      }
    });

    const share2Res = await demoFetch('/api/share/execute', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourcePoolId: 1,
        items: [{ kind: 'file', id: targetFile.id }],
        selectedAccountIds: [],
      }),
    });
    assert.equal(share2Res.status, 200);
    const share2 = (await share2Res.json()) as { batchFolderName: string };
    assert.match(share2.batchFolderName, /^\d{17}$/);
    const maxOccupied = formatCompactLocalTimestamp(new Date(baseMs + 200));
    assert.ok(
      BigInt(share2.batchFolderName) > BigInt(maxOccupied),
      `Expected BigInt-incremented batchFolderName (${share2.batchFolderName}) > ${maxOccupied}`
    );
  });
});
