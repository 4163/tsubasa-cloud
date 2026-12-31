import assert from 'node:assert/strict';
import { IDBFactory } from 'fake-indexeddb';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { createDemoFetch, resetDemoState, runDemoUpload } from '../../src/client/demo/index.js';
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
import type { AccountMoveProgressEvent, DiscrepancyReport } from '../../src/client/types.js';
import { startFakeDriveServer, type FakeDriveServer } from '../helpers/fakeDriveServer.js';
import { createServerTestEnv, type ServerTestEnv } from '../helpers/serverTestEnv.js';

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
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pattern: string;
}

function extractClientSourceRoutes(content: string, filePath: string): DiscoveredRoute[] {
  const discovered = new Map<string, DiscoveredRoute>();
  const rpcRegex =
    /client\.api((?:\.[A-Za-z0-9_$]+|\['[^']+'\]|\["[^"]+"\])+)\.\$(get|post|put|patch|delete|path)\b/g;
  const source = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true);
  const consumedUrls = new Set<ts.Node>();

  function addRoute(method: string, pattern: string): void {
    assert.ok(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method), `${filePath}: unsupported HTTP method ${method}`);
    discovered.set(`${method} ${pattern}`, { method: method as DiscoveredRoute['method'], pattern });
  }

  function rpcPattern(chain: string): string {
    const segments = Array.from(chain.matchAll(/\.([A-Za-z0-9_$]+)|\[['"]([^'"]+)['"]\]/g), (match) => match[1] ?? match[2]);
    return `/api/${segments.join('/')}`;
  }

  function resolveUrl(expression: ts.Expression): string | undefined {
    if (ts.isStringLiteralLike(expression) || ts.isTemplateExpression(expression)) {
      const raw = ts.isTemplateExpression(expression)
        ? expression.head.text + expression.templateSpans.map((span) => `:param${span.literal.text}`).join('')
        : expression.text;
      if (!raw.startsWith('/api/')) return undefined;
      consumedUrls.add(expression);
      return raw.split('?')[0];
    }
    if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return resolveUrl(expression.left);
    }
    if (ts.isIdentifier(expression)) {
      for (let scope: ts.Node | undefined = expression.parent; scope; scope = scope.parent) {
        if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
        for (const statement of scope.statements) {
          if (!ts.isVariableStatement(statement)) continue;
          const declaration = statement.declarationList.declarations.find((candidate) =>
            ts.isIdentifier(candidate.name) && candidate.name.text === expression.text
          );
          if (declaration?.initializer) return resolveUrl(declaration.initializer);
        }
      }
      return undefined;
    }
    if (ts.isCallExpression(expression)) {
      const match = Array.from(expression.getText(source).matchAll(rpcRegex))[0];
      if (match?.[2] === 'path') {
        consumedUrls.add(expression);
        return rpcPattern(match[1]);
      }
    }
    return undefined;
  }

  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      const isFetch = callee === 'fetch';
      const isXhr = ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'open' && callee !== 'window.open';
      const isBeacon = callee === 'navigator.sendBeacon';
      const isNavigation = callee === 'triggerNativeDownload' || callee === 'window.open';
      const url = node.arguments[isXhr ? 1 : 0];
      if ((isFetch || isXhr || isBeacon || isNavigation) && url) {
        const pattern = resolveUrl(url);
        if (pattern) {
          let method = isBeacon ? 'POST' : 'GET';
          if (isFetch && node.arguments[1]) {
            const options = node.arguments[1];
            assert.ok(ts.isObjectLiteralExpression(options), `${filePath}: unresolved fetch options`);
            assert.ok(options.properties.every((property) => !ts.isSpreadAssignment(property) && !ts.isComputedPropertyName(property.name)), `${filePath}: unresolved fetch options`);
            const property = options.properties.find((candidate) =>
              candidate.name && (ts.isIdentifier(candidate.name) || ts.isStringLiteralLike(candidate.name)) && candidate.name.text === 'method'
            );
            if (property) {
              assert.ok(ts.isPropertyAssignment(property) && ts.isStringLiteralLike(property.initializer), `${filePath}: unresolved fetch method`);
              method = property.initializer.text.toUpperCase();
            }
          }
          if (isXhr) {
            const verb = node.arguments[0];
            assert.ok(verb && ts.isStringLiteralLike(verb), `${filePath}: unresolved XHR method`);
            method = verb.text.toUpperCase();
          }
          addRoute(method, pattern);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  for (const match of content.matchAll(rpcRegex)) {
    if (match[2] !== 'path') addRoute(match[2].toUpperCase(), rpcPattern(match[1]));
  }

  function assertConsumedUrls(node: ts.Node): void {
    if (ts.isPropertyAccessExpression(node) && node.name.text === '$path' && /^client\.api(?:\.|\[)/.test(node.getText(source))) {
      assert.ok(ts.isCallExpression(node.parent) && consumedUrls.has(node.parent), `${filePath}: unresolved RPC path ${node.getText(source)}`);
    }
    const raw = ts.isTemplateExpression(node) ? node.head.text : ts.isStringLiteralLike(node) ? node.text : undefined;
    if (raw?.startsWith('/api/')) {
      assert.ok(consumedUrls.has(node), `${filePath}: unresolved API URL ${node.getText(source)}`);
    }
    if (ts.isTemplateExpression(node)) {
      for (const span of node.templateSpans) assertConsumedUrls(span.expression);
      return;
    }
    ts.forEachChild(node, assertConsumedUrls);
  }

  assertConsumedUrls(source);
  return Array.from(discovered.values());
}

function extractClientApiRoutes(clientRoot: string): DiscoveredRoute[] {
  const discovered = new Map<string, DiscoveredRoute>();
  for (const filePath of collectClientSourceFiles(clientRoot)) {
    for (const route of extractClientSourceRoutes(fs.readFileSync(filePath, 'utf8'), filePath)) {
      discovered.set(`${route.method} ${route.pattern}`, route);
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

const DEMO_SIMULATED_UPLOAD_ROUTES = new Set([
  'POST /api/transfers/upload',
  'GET /api/transfers/:param/probe',
  'PUT /api/transfers/:param/chunk',
  'POST /api/jobs/:param/pause',
  'POST /api/jobs/:param/cancel',
]);

describe('client route discovery', () => {
  it('reads fetch, XHR, RPC and navigation methods from their callers', () => {
    const routes = extractClientSourceRoutes([
      "fetch(`/api/jobs/${id}/pause`, { method: 'POST' });",
      "fetch(`/api/jobs/${id}/cancel`, { method: 'POST' });",
      "fetch(`/api/transfers/${id}/probe?sizeBytes=${size}`, { method: 'GET' });",
      "fetch('/api/transfers/upload', { 'method': 'POST' });",
      'function chunk() {',
      '  const url = `/api/transfers/${id}/chunk`;',
      "  xhr.open('PUT', url, true);",
      '}',
      'function small() {',
      '  const url = `/api/files/upload?sizeBytes=${size}` + `&poolId=${pool}`;',
      "  xhr.open('POST', url, true);",
      '}',
      'function release() {',
      '  const url = client.api.instance.release.$path();',
      '  navigator.sendBeacon(url, payload);',
      "  fetch(url, { method: 'DELETE' });",
      '}',
      "client.api.files[':id'].$put();",
      'const download = `/api/files/${id}/download`;',
      'triggerNativeDownload(download);',
      "fetch('/api/health');",
    ].join('\n'), 'routes.ts');
    assert.deepEqual(routes.map((route) => `${route.method} ${route.pattern}`).sort(), [
      'DELETE /api/instance/release',
      'GET /api/files/:param/download',
      'GET /api/health',
      'GET /api/transfers/:param/probe',
      'POST /api/files/upload',
      'POST /api/instance/release',
      'POST /api/jobs/:param/cancel',
      'POST /api/jobs/:param/pause',
      'POST /api/transfers/upload',
      'PUT /api/files/:id',
      'PUT /api/transfers/:param/chunk',
    ]);
  });

  it('rejects unresolved API literals and request methods', () => {
    for (const content of [
      "fetch('/api/jobs/pause', { method });",
      "fetch('/api/jobs/pause', options);",
      "fetch('/api/jobs/pause', { method: 'OPTIONS' });",
      "const unused = '/api/jobs/pause';",
      "fetch('/api/jobs/pause'); const unused = '/api/jobs/pause';",
      'const unused = `/api/jobs/${id}/pause`;',
      "fetch('/api/jobs/pause', { ...options });",
      "fetch('/api/jobs/pause', { ['method']: 'POST' });",
      "xhr.open(method, '/api/transfers/chunk');",
      'const unused = client.api.instance.release.$path();',
      "const unused = client.api['instance'].release.$path();",
    ]) {
      assert.throws(() => extractClientSourceRoutes(content, 'invalid.ts'), /unresolved|unsupported/);
    }
  });
});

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
  let fakeDrive: FakeDriveServer;
  let serverApp: ReturnType<ServerTestEnv['createApp']>;
  let demoFetch: typeof fetch;
  let previousIndexedDb: IDBFactory | undefined;
  let previousBroadcastChannel: typeof BroadcastChannel | undefined;
  let resetDriveRuntimeStateForTests: () => void;

  before(async () => {
    previousIndexedDb = globalThis.indexedDB;
    previousBroadcastChannel = globalThis.BroadcastChannel;
    Object.defineProperty(globalThis, 'indexedDB', {
      value: new IDBFactory(),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      value: undefined,
      configurable: true,
      writable: true,
    });

    fakeDrive = await startFakeDriveServer();
    env = await createServerTestEnv({ env: { TSUBASA_DRIVE_ENDPOINT: fakeDrive.url, TSUBASA_DRIVE_RETRY_SCALE: '0.01' } });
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

  async function authorizeServerFixture(): Promise<void> {
    const { authPool } = await import('../../src/server/drive/core/auth.js');
    fakeDrive.reset();
    const oauthDir = path.join(env.homeDir, '.oauths');
    fs.mkdirSync(oauthDir, { recursive: true });
    for (const name of fs.readdirSync(oauthDir)) fs.unlinkSync(path.join(oauthDir, name));
    for (const [id, email] of [['acc-1', 'alpha@example.com'], ['acc-2', 'beta@example.com']]) {
      const handle = fakeDrive.addAccount({ accountId: id, email, quotaLimitBytes: 15_000_000_000 });
      fakeDrive.seedFolder(email, { id: handle.rootFolderId, name: '_Tsubasa~ Pool main', parents: ['root'] });
      fs.writeFileSync(path.join(oauthDir, `${id}.json`), JSON.stringify({ installed: {
        client_id: handle.clientId, client_secret: handle.clientSecret, redirect_uris: ['http://localhost/api/auth/callback'],
      } }));
      fs.writeFileSync(path.join(oauthDir, `${id}.tokens.json`), JSON.stringify({
        access_token: handle.accessToken, refresh_token: handle.refreshToken, expiry_date: Date.now() + 3_600_000,
      }));
      env.sqlite.prepare('UPDATE accounts SET root_folder_id = ? WHERE id = ?').run(handle.rootFolderId, id);
      if (id === 'acc-1') {
        for (const [driveId, name, size] of [['drv-1', 'dup.txt', 1024], ['drv-2', 'dup.txt', 2048]] as const) {
          fakeDrive.seedFile(email, { id: driveId, name, parents: [handle.rootFolderId], content: Buffer.alloc(size) });
        }
      }
    }
    authPool.scan();
  }

  after(async () => {
    resetDriveRuntimeStateForTests?.();
    await env?.cleanup();
    await fakeDrive?.close();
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

  it('rejects aborted mutations without persisting writes and permits later transactions', async () => {
    await resetDemoState();
    const before = await loadDemoState();
    const original = before.pools[0];
    assert.ok(original);
    await assert.rejects(
      runStoreMutation(['pools'], (tx) => {
        tx.objectStore('pools').put({ ...original, name: 'Aborted rename' });
        tx.abort();
      }),
      /IndexedDB transaction (?:aborted|failed)/
    );
    assert.deepEqual((await loadDemoState()).pools, before.pools);
    await runStoreMutation(['pools'], (tx) => {
      tx.objectStore('pools').put({ ...original, name: 'Committed rename' });
    });
    assert.equal((await loadDemoState()).pools.find((pool) => pool.id === original.id)?.name, 'Committed rename');
  });

  const pairedScenarioRoutes = new Set([
    'GET /api/pools', 'POST /api/pools', 'PATCH /api/pools/:id', 'DELETE /api/pools/:id',
    'GET /api/storage/overview', 'POST /api/storage/placement/batch',
    'GET /api/folders', 'POST /api/folders', 'DELETE /api/folders', 'GET /api/files',
    'POST /api/items/move', 'POST /api/files/:id/trash', 'POST /api/files/:id/restore',
    'DELETE /api/files/:id/permanent', 'GET /api/trash',
    'POST /api/share/inspect', 'POST /api/share/validate', 'GET /api/share/links',
  ]);

  interface DemoFixtureContext {
    accountId: string;
    fileId: string;
    folderId: string;
    targetFolderPath: string;
    emptyAccountId: string;
  }

  interface RouteFixture {
    route: string;
    serverPath: string;
    demoPath?: (context: DemoFixtureContext) => string;
    serverBody?: Record<string, unknown>;
    demoBody?: (context: DemoFixtureContext) => Record<string, unknown>;
    status?: number;
    exception?: { reason: string; keys: [string, ...string[]] };
  }

  const routeFixtures: RouteFixture[] = [
    {
      route: 'GET /api/accounts/pool',
      serverPath: '/api/accounts/pool?poolId=1'
    },
    {
      route: 'GET /api/accounts/auth-url/:id',
      serverPath: '/api/accounts/auth-url/acc-1',
      demoPath: ({ accountId }) => `/api/accounts/auth-url/${accountId}`
    },
    ...['disable', 'enable'].map((action) => ({
      route: `POST /api/accounts/:id/${action}`,
      serverPath: `/api/accounts/acc-1/${action}`,
      demoPath: ({ accountId }: DemoFixtureContext) => `/api/accounts/${accountId}/${action}`
    })),
    {
      route: 'POST /api/accounts/:id/pool',
      serverPath: '/api/accounts/acc-2/pool',
      demoPath: ({ emptyAccountId }) => `/api/accounts/${emptyAccountId}/pool`,
      serverBody: { poolId: 1 },
    },
    {
      route: 'POST /api/accounts/:id/evacuate/plan',
      serverPath: '/api/accounts/acc-1/evacuate/plan',
      demoPath: ({ accountId }) => `/api/accounts/${accountId}/evacuate/plan`,
      serverBody: { removeAfter: true },
    },
    {
      route: 'POST /api/accounts/:id/evacuate',
      serverPath: '/api/accounts/acc-2/evacuate',
      demoPath: ({ emptyAccountId }) => `/api/accounts/${emptyAccountId}/evacuate`,
      serverBody: { removeAfter: false, keepEnabled: true, wait: true },
    },
    {
      route: 'GET /api/jobs',
      serverPath: '/api/jobs',
    },
    {
      route: 'GET /api/jobs/:id',
      serverPath: '/api/jobs/missing-job',
      status: 404,
    },
    {
      route: 'POST /api/jobs/:id/resume',
      serverPath: '/api/jobs/missing-job/resume',
      serverBody: {},
      status: 404,
    },
    {
      route: 'POST /api/accounts/hydrate/:id',
      serverPath: '/api/accounts/hydrate/acc-1',
      demoPath: ({ accountId }) => `/api/accounts/hydrate/${accountId}`,
      exception: {
        reason: 'Demo hydration preserves seeded personas and returns their identity without a live Drive profile',
        keys: ['accountId', 'email', 'poolId']
      },
    },
    {
      route: 'POST /api/accounts/oauth/import',
      serverPath: '/api/accounts/oauth/import',
      serverBody: {
        filename: 'parity.json',
        content: JSON.stringify({
          installed: {
            client_id: 'parity-client',
            client_secret: 'parity-secret',
            redirect_uris: ['http://localhost/api/auth/callback'],
          },
        }),
        poolId: 1,
      },
      status: 201
    },
    {
      route: 'DELETE /api/accounts/:id',
      serverPath: '/api/accounts/acc-2?wait=true',
      demoPath: ({ emptyAccountId }) => `/api/accounts/${emptyAccountId}`,
    },
    {
      route: 'POST /api/items/copy',
      serverPath: '/api/items/copy',
      serverBody: {
        poolId: 1,
        items: [{ kind: 'folder', id: '1:/Docs' }],
        targetFolderPath: '/Target',
      },
      demoBody: ({ folderId, targetFolderPath }) => ({
        poolId: 1,
        items: [{ kind: 'folder', id: folderId }],
        targetFolderPath,
      }),
    },
    {
      route: 'POST /api/items/rename',
      serverPath: '/api/items/rename',
      serverBody: {
        poolId: 1, kind: 'file', id: 'srv-file-1', name: 'renamed.txt'
      },
      demoBody: ({ fileId }) => ({ poolId: 1, kind: 'file', id: fileId, name: 'renamed.txt' })
    },
    {
      route: 'DELETE /api/trash/empty',
      serverPath: '/api/trash/empty?poolId=1'
    },
    {
      route: 'POST /api/instance/claim',
      serverPath: '/api/instance/claim',
      serverBody: { instanceId: 'parity-browser', ownerKind: 'browser' },
      exception: {
        reason: 'Demo has no OAuth callback generation or cross-process authentication event delivery',
        keys: ['acquired', 'ownerKind', 'ownerTier', 'clientTier', 'leaseTtlMs']
      },
    },
    {
      route: 'POST /api/instance/heartbeat',
      serverPath: '/api/instance/heartbeat',
      serverBody: { instanceId: 'parity-browser', ownerKind: 'browser' },
      exception: {
        reason: 'Demo has no OAuth callback generation or cross-process authentication event delivery',
        keys: ['active', 'ownerKind', 'ownerTier', 'clientTier', 'leaseTtlMs']
      },
    },
    {
      route: 'POST /api/instance/release',
      serverPath: '/api/instance/release',
      serverBody: { instanceId: 'parity-browser' },
    },
    {
      route: 'POST /api/sync/:id',
      serverPath: '/api/sync/acc-1',
      demoPath: ({ accountId }) => `/api/sync/${accountId}`,
      exception: {
        reason: 'Demo sync returns a simulated change count without running Drive change reconciliation',
        keys: ['accountId', 'changes']
      },
    },
    {
      route: 'POST /api/sync/all',
      serverPath: '/api/sync/all?poolId=1'
    },
    {
      route: 'POST /api/sync/rebalance/auto/:accountId',
      serverPath: '/api/sync/rebalance/auto/acc-1',
      demoPath: ({ accountId }) => `/api/sync/rebalance/auto/${accountId}`
    },
    {
      route: 'GET /api/sync/external-changes/:accountId',
      serverPath: '/api/sync/external-changes/acc-1',
      demoPath: ({ accountId }) => `/api/sync/external-changes/${accountId}`
    },
    ...['accept', 'accept-all', 'eject-all', 'conflict', 'conflicts-batch', 'move-to-root', 'remove-missing'].map((action) => ({
      route: `POST /api/sync/resolve/${action}`,
      serverPath: `/api/sync/resolve/${action}`,
      serverBody: {
        accountId: 'share-account',
        driveFileId: 'external-drive-file',
        resolution: 'keep_both',
        targetVirtualPath: '/external.txt',
        items: [{ driveFileId: 'external-drive-file', virtualPath: '/external.txt', sizeBytes: 1 }],
      },
      status: 403,
    })),
    {
      route: 'POST /api/pools/:id/clear-share',
      serverPath: '/api/pools/1000000/clear-share'
    },
    {
      route: 'POST /api/share/execute',
      serverPath: '/api/share/execute',
      serverBody: {
        sourcePoolId: 1000000, items: [{ kind: 'file', id: 'share-file' }], selectedAccountIds: []
      },
      status: 403
    },
    {
      route: 'GET /api/lan/status',
      serverPath: '/api/lan/status',
    },
    {
      route: 'POST /api/lan/config',
      serverPath: '/api/lan/config',
      serverBody: { enabled: false },
    },
    {
      route: 'POST /api/lan/pairing-code',
      serverPath: '/api/lan/pairing-code',
      status: 403,
    },
    {
      route: 'POST /api/lan/revoke',
      serverPath: '/api/lan/revoke',
    },
  ];

  it('requires an explicit paired fixture or demo transfer exception for every discovered client route', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
    const routes = extractClientApiRoutes(path.join(repoRoot, 'src', 'client'));
    assert.ok(routes.length >= 35);
    const discovered = new Set(routes.map((route) => `${route.method} ${route.pattern}`));
    for (const route of DEMO_SIMULATED_UPLOAD_ROUTES) assert.ok(discovered.has(route), `Stale demo upload exception: ${route}`);
    const covered = new Set([...pairedScenarioRoutes, ...routeFixtures.map((fixture) => fixture.route), 'POST /api/lan/pair', 'POST /api/sync/rebalance/batch/stream', ...DEMO_INTERCEPTED_BINARY_ROUTES, ...DEMO_SIMULATED_UPLOAD_ROUTES]);
    assert.deepEqual(Array.from(discovered).filter((route) => !covered.has(route)), []);
    assert.equal(new Set(routeFixtures.map((fixture) => fixture.route)).size, routeFixtures.length);
    for (const fixture of routeFixtures) assert.equal(pairedScenarioRoutes.has(fixture.route), false, fixture.route);
  });

  for (const fixture of routeFixtures) {
    it(`checks real server parity for ${fixture.route}`, async () => {
      await seedServerParityFixture();
      await authorizeServerFixture();
      await resetDemoState();
      const state = await loadDemoState();
      const demoFile = state.files.find((file) => file.poolId === 1 && !file.isTrashed);
      assert.ok(demoFile);
      const demoAccount = state.accounts.find((account) => account.id === demoFile.accountId);
      const sourceFolder = state.folders.find((folder) => folder.id === demoFile.folderId);
      const targetFolder = state.folders.find((folder) => folder.poolId === 1 && folder.virtualPath !== sourceFolder?.virtualPath && !folder.virtualPath.startsWith(`${sourceFolder?.virtualPath}/`));
      assert.ok(demoAccount && sourceFolder && targetFolder);
      const context: DemoFixtureContext = {
        accountId: demoAccount.id,
        fileId: demoFile.id,
        folderId: sourceFolder.id,
        targetFolderPath: targetFolder.virtualPath,
        emptyAccountId: 'empty-account',
      };
      env.sqlite.prepare("INSERT INTO pools (id, name, slug, drive_folder_name, is_share_pool) VALUES (1000000, 'Share Pool', 'share', '_Tsubasa~ Pool share', 1)").run();
      env.sqlite.prepare("INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, sync_state) VALUES ('share-account', 'share@example.com', 'Share', 1000000, 15000000000, 0, 'idle')").run();
      await runStoreMutation(['pools', 'accounts'], (tx) => {
        tx.objectStore('pools').put({ ...state.pools[0], id: 1000000, slug: 'share', isSharePool: true });
        tx.objectStore('accounts').put({ ...demoAccount, id: 'share-account', poolId: 1000000 });
        tx.objectStore('accounts').put({ ...demoAccount, id: 'empty-account', poolId: 1 });
      });
      const method = fixture.route.split(' ')[0];
      const makeInit = (body: Record<string, unknown> | undefined): RequestInit => ({ method, ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) } : {}) });
      if (fixture.route === 'POST /api/instance/heartbeat' || fixture.route === 'POST /api/instance/release') {
        const claim = await serverApp.request('/api/instance/claim', makeInit({ instanceId: 'parity-browser', ownerKind: 'browser' }));
        assert.equal(claim.status, 200);
      }
      if (fixture.route.endsWith('/enable')) {
        const responses = await Promise.all([
          serverApp.request('/api/accounts/acc-1/disable', makeInit(undefined)),
          demoFetch(`/api/accounts/${context.accountId}/disable`, makeInit(undefined)),
        ]);
        for (const response of responses) assert.equal(response.status, 200);
      }
      const demoBody = fixture.demoBody?.(context) ?? fixture.serverBody;
      const [serverResponse, demoResponse] = await Promise.all([
        serverApp.request(fixture.serverPath, makeInit(fixture.serverBody)),
        demoFetch(fixture.demoPath?.(context) ?? fixture.serverPath, makeInit(demoBody)),
      ]);
      assert.equal(serverResponse.status, fixture.status ?? 200, `server ${fixture.route}: ${await serverResponse.clone().text()}`);
      assert.equal(demoResponse.status, serverResponse.status, `demo ${fixture.route}: ${await demoResponse.clone().text()}`);
      const serverBody = await serverResponse.json() as Record<string, unknown>;
      const actual = await demoResponse.json() as Record<string, unknown>;
      if (fixture.exception) {
        assert.ok(fixture.exception.reason.length > 0);
        assertKeySuperset(actual, fixture.exception.keys, fixture.route);
        assertKeySuperset(serverBody, fixture.exception.keys.filter((key) => key !== 'changes'), `server ${fixture.route}`);
      } else {
        assertKeySuperset(actual, Object.keys(serverBody), fixture.route);
      }
      if (fixture.status === 403) assert.equal(actual.code, serverBody.code, fixture.route);
      if (fixture.route.endsWith('/disable') || fixture.route.endsWith('/enable')) {
        const disabled = fixture.route.endsWith('/disable');
        assert.equal((await loadDemoState()).accounts.find((account) => account.id === context.accountId)?.isDisabled, disabled);
        assert.equal((env.sqlite.prepare('SELECT is_disabled FROM accounts WHERE id = ?').get('acc-1') as { is_disabled: number }).is_disabled, disabled ? 1 : 0);
      }
    });
  }

  it('advertises the static LAN frontend in demo health', async () => {
    const response = await demoFetch('/api/health');
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    assert.equal(body.lanFrontend, 'static');
  });

  it('handles LAN pairing stubs in demo and rejects loopback pairing on server', async () => {
    async function readDemoLanStatus(): Promise<{ enabled: boolean; sessionCount: number }> {
      const response = await demoFetch('/api/lan/status');
      assert.equal(response.status, 200);
      return response.json();
    }

    const enableLan = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    };
    const pairRequest = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '12345678' }),
    };
    try {
      await resetDemoState();
      const disabledPairRes = await demoFetch('/api/lan/pair', pairRequest);
      assert.equal(disabledPairRes.status, 403);
      assert.deepEqual(await disabledPairRes.json(), {
        error: 'Mobile browser access is off',
        code: 'LAN_ACCESS_DISABLED',
      });
      const enabledRes = await demoFetch('/api/lan/config', enableLan);
      assert.equal(enabledRes.status, 200);
      assert.equal((await readDemoLanStatus()).enabled, true);
      const [serverRes, demoBadRes, demoNonDigitRes, demoGoodRes] = await Promise.all([
        serverApp.request('/api/lan/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: 'ABCD-1234' }),
        }),
        demoFetch('/api/lan/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: '' }),
        }),
        demoFetch('/api/lan/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: 'DEMO-1234' }),
        }),
        demoFetch('/api/lan/pair', pairRequest),
      ]);
      assert.equal(serverRes.status, 400);
      assert.equal(((await serverRes.json()) as { code?: string }).code, 'VALIDATION_ERROR');
      assert.equal(demoBadRes.status, 401);
      assert.equal(((await demoBadRes.json()) as { code?: string }).code, 'INVALID_PAIRING_CODE');
      assert.equal(demoNonDigitRes.status, 401);
      assert.equal(((await demoNonDigitRes.json()) as { code?: string }).code, 'INVALID_PAIRING_CODE');
      assert.equal(demoGoodRes.status, 200);
      const pairBody = (await demoGoodRes.json()) as Record<string, unknown>;
      assert.equal(pairBody.paired, true);
      assert.equal(typeof pairBody.expiresAt, 'number');
      assert.equal((await readDemoLanStatus()).sessionCount, 1);
      const secondPairRes = await demoFetch('/api/lan/pair', pairRequest);
      assert.equal(secondPairRes.status, 200);
      assert.equal((await readDemoLanStatus()).sessionCount, 2);
      for (const sessionCount of [1, 0, 0]) {
        const logoutRes = await demoFetch('/api/lan/logout', { method: 'POST' });
        assert.equal(logoutRes.status, 200);
        assert.deepEqual(await logoutRes.json(), { paired: false });
        assert.equal((await readDemoLanStatus()).sessionCount, sessionCount);
      }
      const resetPairRes = await demoFetch('/api/lan/pair', pairRequest);
      assert.equal(resetPairRes.status, 200);
      assert.equal((await readDemoLanStatus()).sessionCount, 1);
      await resetDemoState();
      const resetStatus = await readDemoLanStatus();
      assert.equal(resetStatus.enabled, false);
      assert.equal(resetStatus.sessionCount, 0);
      const reenabledRes = await demoFetch('/api/lan/config', enableLan);
      assert.equal(reenabledRes.status, 200);
      assert.equal((await readDemoLanStatus()).sessionCount, 0);
    } finally {
      await resetDemoState();
    }
  });

  it('matches status codes and top-level payload shapes for pools, storage, placement, folders, files, move 409, trash, and external changes', async () => {
    await seedServerParityFixture();
    await resetDemoState();

    const [srvPoolsRes, demoPoolsRes] = await Promise.all([
      serverApp.request('/api/pools'),
      demoFetch('/api/pools'),
    ]);
    assert.equal(srvPoolsRes.status, 200);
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
    assert.equal(srvCreatePoolRes.status, 201);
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
    assert.equal(srvPatchPoolRes.status, 200);
    assert.equal(demoPatchPoolRes.status, srvPatchPoolRes.status);
    assertKeySuperset(
      (await demoPatchPoolRes.json()) as Record<string, unknown>,
      Object.keys((await srvPatchPoolRes.json()) as Record<string, unknown>),
      'PATCH /api/pools/:id'
    );

    const exact107Utf8 = `${'あ'.repeat(35)}ab`;
    const over108Utf8 = 'あ'.repeat(36);
    const [srvUtf8Ok, demoUtf8Ok] = await Promise.all([
      serverApp.request(`/api/pools/${srvCreatedPool.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: exact107Utf8 }),
      }),
      demoFetch(`/api/pools/${demoCreatedPool.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: exact107Utf8 }),
      }),
    ]);
    assert.equal(srvUtf8Ok.status, 200);
    assert.equal(demoUtf8Ok.status, 200);

    for (const invalidName of [over108Utf8, 'bad\x07name']) {
      const [srvBad, demoBad] = await Promise.all([
        serverApp.request(`/api/pools/${srvCreatedPool.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: invalidName }),
        }),
        demoFetch(`/api/pools/${demoCreatedPool.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: invalidName }),
        }),
      ]);
      assert.equal(srvBad.status, 400);
      assert.equal(demoBad.status, 400);
      assert.equal(((await srvBad.json()) as { code: string }).code, 'INVALID_POOL_NAME');
      assert.equal(((await demoBad.json()) as { code: string }).code, 'INVALID_POOL_NAME');
    }

    const [srvDeletePoolRes, demoDeletePoolRes] = await Promise.all([
      serverApp.request(`/api/pools/${srvCreatedPool.id}`, { method: 'DELETE' }),
      demoFetch(`/api/pools/${demoCreatedPool.id}`, { method: 'DELETE' }),
    ]);
    assert.equal(srvDeletePoolRes.status, 200);
    assert.equal(demoDeletePoolRes.status, srvDeletePoolRes.status);
    assertKeySuperset(
      (await demoDeletePoolRes.json()) as Record<string, unknown>,
      Object.keys((await srvDeletePoolRes.json()) as Record<string, unknown>),
      'DELETE /api/pools/:id'
    );

    const [srvStorageRes, demoStorageRes] = await Promise.all([
      serverApp.request('/api/storage/overview?poolId=1'),
      demoFetch('/api/storage/overview?poolId=1'),
    ]);
    assert.equal(srvStorageRes.status, 200);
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
    assert.equal(srvPlaceRes.status, 200);
    assert.equal(demoPlaceRes.status, srvPlaceRes.status);
    assertKeySuperset(
      (await demoPlaceRes.json()) as Record<string, unknown>,
      Object.keys((await srvPlaceRes.json()) as Record<string, unknown>),
      'POST /api/storage/placement/batch'
    );

    const [srvFoldersRes, demoFoldersRes] = await Promise.all([
      serverApp.request('/api/folders?poolId=1'),
      demoFetch('/api/folders?poolId=1'),
    ]);
    assert.equal(srvFoldersRes.status, 200);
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
    assert.equal(srvCreateFolderRes.status, 201);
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
    assert.equal(srvDelFolderRes.status, 200);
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
    assert.equal(srvFilesRes.status, 200);
    assert.equal(demoFilesRes.status, srvFilesRes.status);
    const srvFiles = (await srvFilesRes.json()) as { files: Array<Record<string, unknown>> };
    const demoFiles = (await demoFilesRes.json()) as { files: Array<Record<string, unknown>> };
    assertKeySuperset(demoFiles, Object.keys(srvFiles), 'GET /api/files');

    const demoTargetFile = demoFiles.files.find(
      (f) => typeof f.virtualPath === 'string' && f.virtualPath.startsWith('/Documents/')
    );
    assert.ok(demoTargetFile, 'Expected seeded file under /Documents in demo pool 1');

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
    assert.equal(srvTrashRes.status, 200);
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
    assert.equal(srvListTrashRes.status, 200);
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
    assert.equal(srvRestoreRes.status, 200);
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

    await Promise.all([
      serverApp.request('/api/files/srv-file-1/trash', { method: 'POST' }),
      demoFetch(`/api/files/${encodeURIComponent(copiedFile.id)}/trash`, { method: 'POST' }),
    ]);
    const [srvPurgeRes, demoPurgeRes] = await Promise.all([
      serverApp.request('/api/files/srv-file-1/permanent', { method: 'DELETE' }),
      demoFetch(`/api/files/${encodeURIComponent(copiedFile.id)}/permanent`, { method: 'DELETE' }),
    ]);
    assert.equal(srvPurgeRes.status, 200);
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
    await authorizeServerFixture();
    await resetDemoState();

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

    const serverStream = await serverApp.request('/api/sync/rebalance/batch/stream', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileIds: ['srv-file-1'], targetAccountId: 'acc-2' }),
    });
    assert.equal(serverStream.status, 200);
    assert.match(serverStream.headers.get('content-type') ?? '', /ndjson/i);
    assert.ok(serverStream.body);
    const serverEvents: AccountMoveProgressEvent[] = [];
    await readNdjsonEvents(serverStream.body, (event) => serverEvents.push(event));
    assert.deepEqual(serverEvents.map((event) => event.type), ['start', 'file_start', 'file_done', 'complete']);
    const events: AccountMoveProgressEvent[] = [];
    await readNdjsonEvents(streamRes.body, (ev) => events.push(ev));
    assert.equal(events[0]?.type, 'start');
    assert.ok(events.some((e) => e.type === 'file_start'));
    assert.ok(events.some((e) => e.type === 'file_done'));
    assert.equal(events[events.length - 1]?.type, 'complete');
    assert.deepEqual(events.map((event) => event.type), serverEvents.map((event) => event.type));
    for (let index = 0; index < serverEvents.length; index++) {
      assertKeySuperset(events[index] as unknown as Record<string, unknown>, Object.keys(serverEvents[index]), `NDJSON ${serverEvents[index].type}`);
    }
    assert.deepEqual(events.at(-1), { type: 'complete', movedCount: 1, failedCount: 0, movedBytes: movableFile.sizeBytes });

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
    assert.equal(srvInspectRes.status, 200);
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
    assert.equal(srvInvalidValidateRes.status, 200);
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
    assert.equal(srvLinksRes.status, 200);
    assert.equal(demoLinksRes.status, srvLinksRes.status);
    assertKeySuperset(
      (await demoLinksRes.json()) as Record<string, unknown>,
      Object.keys((await srvLinksRes.json()) as Record<string, unknown>),
      'GET /api/share/links'
    );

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

  for (const action of ['accept', 'accept-all'] as const) {
    it(`promotes stored and derived siblings after ${action} and rejects stale Trash targets`, async () => {
      await resetDemoState();
      const accountId = 'demo-acc-4';
      const state = await loadDemoState();
      const original = state.discrepancies.find((d) => d.accountId === accountId);
      assert.ok(original);
      const primary = { ...original.unindexed[0], driveFileId: 'primary' };
      const extra = { ...primary, driveFileId: 'second' };
      const different = { ...primary, driveFileId: 'third', hash: 'changed' };
      const scan = async () => {
        const response = await demoFetch(`/api/sync/external-changes/${accountId}`);
        assert.equal(response.status, 200);
        return await response.json() as DiscrepancyReport;
      };
      const resolve = (operation: string, body: Record<string, unknown>) =>
        demoFetch(`/api/sync/resolve/${operation}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ accountId, ...body }),
        });
      await runStoreMutation(['discrepancies'], (tx) => {
        tx.objectStore('discrepancies').put({
          ...original, unindexed: [extra, primary, different], modified: [], missingRemote: [],
        });
      });
      const before = await scan();
      assert.deepEqual(before.unindexed.map((item) => item.driveFileId), [primary.driveFileId]);
      assert.deepEqual(before.conflicts.map((item) => item.isExactDuplicate), [true, false]);
      const [stored] = before.conflicts;
      const modified = '2026-10-28T16:02:31.534Z';
      stored.existingFile.updatedAt = modified;
      await runStoreMutation(['discrepancies'], (tx) => {
        tx.objectStore('discrepancies').put({
          ...before, conflicts: [stored], unindexed: [primary, different],
        });
      });
      const expected = { source: 'unindexed', accountId, fileId: '', driveFileId: primary.driveFileId };
      const duplicate = { driveFileId: extra.driveFileId, targetVirtualPath: extra.virtualPath, expectedTarget: expected };
      const accepted = await resolve(action, action === 'accept'
        ? { driveFileId: primary.driveFileId }
        : { conflictTargetDriveFileIds: [primary.driveFileId, 'missing'] });
      assert.equal(accepted.status, 200);
      const record = (await loadDemoState()).files.find((f) => f.driveFileId === primary.driveFileId);
      assert.ok(record);
      const body = await accepted.json();
      if (action === 'accept') {
        assert.equal(body.id, record.id);
      } else {
        assert.deepEqual(body, {
          acceptedCount: 1, skippedConflicts: [],
          promotedTargets: [{ driveFileId: primary.driveFileId, fileId: record.id, virtualPath: primary.virtualPath }],
        });
      }
      const after = await scan();
      assert.equal(after.unindexed.length, 0);
      assert.deepEqual(after.conflicts.map((c) => [
        c.driveFileId, c.conflictSource, c.existingFile.fileId, c.existingFile.updatedAtSource, c.existingFile.updatedAt,
      ]), [
        [extra.driveFileId, 'indexed', record.id, 'drive', modified],
        [different.driveFileId, 'indexed', record.id, 'drive', null],
      ]);
      const stale = await resolve('conflict', { ...duplicate, resolution: 'deduplicate' });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).code, 'ITEM_EXISTS');
      const indexed = { ...expected, source: 'indexed', fileId: record.id };
      const incoming = { ...duplicate, driveFileId: different.driveFileId, expectedTarget: indexed };
      const batch = await resolve('conflicts-batch', {
        resolution: 'deduplicate',
        items: [{ ...duplicate, expectedTarget: indexed }, { ...incoming, requireExactMatch: false }],
      });
      assert.equal(batch.status, 200);
      const result = await batch.json();
      assert.equal(result.resolvedCount, 1);
      assert.equal(result.failedCount, 1);
      assert.equal(result.results[1].code, 'ITEM_EXISTS');
      assert.deepEqual((await scan()).conflicts.map((c) => c.driveFileId), [different.driveFileId]);
      const discard = await resolve('conflict', {
        ...incoming, resolution: 'deduplicate', requireExactMatch: false,
      });
      assert.equal(discard.status, 200);
      assert.deepEqual((await scan()).conflicts, []);
      assert.ok((await loadDemoState()).files.some((file) => file.id === record.id && !file.isTrashed));
    });
  }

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

    const waitForRebalanceAfterUnlock = async (fileId: string, targetAccountId: string): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (true) {
        const res = await demoFetch('/api/sync/rebalance/file', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileId, targetAccountId }),
        });
        if (res.status === 200) {
          return;
        }
        const body = (await res.json()) as { code?: string; error?: string };
        if (res.status === 409 && body.code === 'ACCOUNT_BUSY' && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          continue;
        }
        assert.fail(
          `Expected account lock to release with 200, got ${res.status} (${body.code ?? body.error ?? 'unknown'})`
        );
      }
    };

    winnerController.abort();
    await winnerRes.body?.cancel();
    await waitForRebalanceAfterUnlock(acc1Files[0].id, 'demo-acc-2');

    await resetDemoState();
    const uploadProgress = Promise.withResolvers<void>();
    const progressTimeout = setTimeout(() => {
      uploadProgress.reject(new Error('Demo upload did not report progress within 5 seconds'));
    }, 5_000);
    const uploadPromise = runDemoUpload({
      poolId: 1,
      virtualPath: '/Documents/stale-after-reset.bin',
      sizeBytes: 512 * 1024,
      mimeType: 'application/octet-stream',
      conflictMode: 'reject',
      onProgress: () => uploadProgress.resolve(),
    });
    try {
      await uploadProgress.promise;
    } finally {
      clearTimeout(progressTimeout);
    }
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

    const streamResetState = await loadDemoState();
    const streamFiles = streamResetState.files.filter(
      (f) => f.poolId === 1 && !f.isTrashed && f.accountId === 'demo-acc-1'
    );
    assert.ok(streamFiles.length >= 2, 'Expected at least 2 active files on demo-acc-1 after reset');

    const streamRes = await demoFetch('/api/sync/rebalance/batch/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileIds: [streamFiles[0].id, streamFiles[1].id],
        targetAccountId: 'demo-acc-2',
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.ok(streamRes.body, 'Expected readable stream body for rebalance batch stream');

    const reader = streamRes.body.getReader();
    const decoder = new TextDecoder();
    let streamOutput = '';
    try {
      while (!streamOutput.includes('\n')) {
        const { done, value } = await reader.read();
        if (done) break;
        streamOutput += decoder.decode(value, { stream: true });
      }
      const firstLine = streamOutput.split('\n')[0] ?? '';
      const firstEvent = JSON.parse(firstLine) as { type?: string };
      assert.equal(firstEvent.type, 'start');

      await resetDemoState();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        streamOutput += decoder.decode(value, { stream: true });
      }
      streamOutput += decoder.decode();
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    const events = streamOutput
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type?: string; movedCount?: number });
    const completeEvent = events.find((event) => event.type === 'complete');
    assert.equal(completeEvent, undefined, 'Reset-aborted rebalance stream must not emit complete');

    const stateAfterStreamReset = await loadDemoState();
    for (const file of streamFiles.slice(0, 2)) {
      const liveFile = stateAfterStreamReset.files.find((f) => f.id === file.id);
      assert.equal(
        liveFile?.accountId,
        'demo-acc-1',
        `Stale rebalance stream must not move ${file.id} after resetDemoState`
      );
    }

    await waitForRebalanceAfterUnlock(streamFiles[0].id, 'demo-acc-2');
  });

  it('enforces V4 atomic folder move staging and ancestor-file collision checks across move, copy, createFolder, upload, and restore', async () => {
    await resetDemoState();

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

    await resetDemoState();
    const exclState = await loadDemoState();
    const pool1Accounts = exclState.accounts
      .filter((a) => a.poolId === 1 && a.authorized && !a.isDisabled)
      .sort((a, b) => a.quotaUsedBytes - b.quotaUsedBytes);
    assert.ok(pool1Accounts.length >= 3);
    const receiverAcc = pool1Accounts[0];
    const excludedAcc = pool1Accounts[1];
    const sourceAcc = pool1Accounts.find(
      (a) => a.id !== receiverAcc.id && a.id !== excludedAcc.id && exclState.files.some((f) => f.accountId === a.id)
    );
    assert.ok(sourceAcc);

    const conflictPlanRes = await demoFetch(`/api/accounts/${encodeURIComponent(sourceAcc.id)}/evacuate/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetAccountId: excludedAcc.id, excludeAccountIds: [excludedAcc.id] }),
    });
    assert.equal(conflictPlanRes.status, 400);

    const excludeAllOthers = pool1Accounts.filter((a) => a.id !== sourceAcc.id).map((a) => a.id);
    const blockedPlanRes = await demoFetch(`/api/accounts/${encodeURIComponent(sourceAcc.id)}/evacuate/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ removeAfter: true, excludeAccountIds: excludeAllOthers }),
    });
    assert.equal(blockedPlanRes.status, 200);
    const blockedPlan = (await blockedPlanRes.json()) as { canProceed: boolean; blockedReason: string | null };
    assert.equal(blockedPlan.canProceed, false);
    assert.ok(blockedPlan.blockedReason);

    const excludeExceptReceiver = pool1Accounts
      .filter((a) => a.id !== sourceAcc.id && a.id !== receiverAcc.id)
      .map((a) => a.id);
    const execEvacRes = await demoFetch(`/api/accounts/${encodeURIComponent(sourceAcc.id)}/evacuate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ removeAfter: true, excludeAccountIds: excludeExceptReceiver }),
    });
    assert.equal(execEvacRes.status, 200);
    const execEvacBody = (await execEvacRes.json()) as {
      status: string;
      removed: boolean;
      queued: boolean;
      targetAccountSummary: Array<{ accountId: string | null }>;
    };
    assert.equal(execEvacBody.status, 'completed');
    assert.equal(execEvacBody.removed, true);
    assert.equal(execEvacBody.queued, false);
    assert.ok(execEvacBody.targetAccountSummary.length > 0);
    assert.ok(execEvacBody.targetAccountSummary.every((entry) => entry.accountId === receiverAcc.id));

    await seedServerParityFixture();
    await authorizeServerFixture();
    await resetDemoState();
    const invalidBodyState = await loadDemoState();
    const demoCheckAcc = invalidBodyState.accounts.find((a) => a.poolId === 1 && a.authorized);
    assert.ok(demoCheckAcc);

    for (const rawPayload of ['null', '123', '[]']) {
      for (const suffix of ['evacuate/plan', 'evacuate']) {
        const [srvInvalidRes, demoInvalidRes]: [Response, Response] = await Promise.all([
          serverApp.request(`/api/accounts/acc-1/${suffix}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: rawPayload,
          }),
          demoFetch(`/api/accounts/${encodeURIComponent(demoCheckAcc.id)}/${suffix}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: rawPayload,
          }),
        ]);
        assert.equal(srvInvalidRes.status, 400, `server /${suffix} should reject ${rawPayload}`);
        assert.equal(demoInvalidRes.status, 400, `demo /${suffix} should reject ${rawPayload}`);
        const srvErr = (await srvInvalidRes.json()) as { code?: string };
        const demoErr = (await demoInvalidRes.json()) as { code?: string };
        assert.equal(srvErr.code, 'VALIDATION_ERROR');
        assert.equal(demoErr.code, 'VALIDATION_ERROR');
      }
    }

    const delExclPool1 = invalidBodyState.accounts
      .filter((a) => a.poolId === 1 && a.authorized && !a.isDisabled)
      .sort((a, b) => a.quotaUsedBytes - b.quotaUsedBytes);
    const delReceiver = delExclPool1[0];
    const delSource = delExclPool1.find(
      (a) => a.id !== delReceiver.id && invalidBodyState.files.some((f) => f.accountId === a.id)
    );
    assert.ok(delSource);
    const delSourceFileIds = invalidBodyState.files
      .filter((f) => f.accountId === delSource.id)
      .map((f) => f.id);
    const delExcludeIds = delExclPool1
      .filter((a) => a.id !== delSource.id && a.id !== delReceiver.id)
      .map((a) => a.id);
    const demoDeleteExclRes = await demoFetch(
      `/api/accounts/${encodeURIComponent(delSource.id)}?excludeAccountIds=${encodeURIComponent(delExcludeIds.join(','))}`,
      { method: 'DELETE' }
    );
    assert.equal(demoDeleteExclRes.status, 200);
    const afterDemoDeleteExcl = await loadDemoState();
    for (const fileId of delSourceFileIds) {
      assert.equal(
        afterDemoDeleteExcl.files.find((f) => f.id === fileId)?.accountId,
        delReceiver.id
      );
    }
  });

  it('enforces V7 copy counter numbering, upload validation, folder collision, keep_both numbering, and replace size credit', async () => {
    await resetDemoState();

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

    const invalidSeg = await runDemoUpload({
      poolId: 1,
      virtualPath: '/Documents/../escape.txt',
      sizeBytes: 10,
      mimeType: 'text/plain',
      conflictMode: 'reject',
    });
    assert.equal(invalidSeg.ok, false);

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

    assert.equal(computeLowestCommonParentDir(['/a/b/c.txt', '/a/b/d/e.txt']), '/a/b');
    assert.equal(computeLowestCommonParentDir(['/x/1.txt', '/y/2.txt']), '/');
    assert.equal(isDescendantPath('/a/b/c', '/a'), true);
    assert.equal(isDescendantPath('/ab/c', '/a'), false);
    assert.deepEqual(splitFileNameExtension('archive.tar.gz'), { stem: 'archive.tar', ext: '.gz' });
    assert.deepEqual(splitFileNameExtension('.env'), { stem: '.env', ext: '' });
    assert.match(formatCompactLocalTimestamp(new Date(2026, 11, 21, 8, 5, 9, 7)), /^20261221080509007$/);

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

  it('evacuates trashed files from deleted folders in demo without resurrecting deleted folders', async () => {
    await resetDemoState();
    const initial = await loadDemoState();
    const activeAccounts = initial.accounts.filter((a) => a.poolId === 1 && a.authorized && !a.isDisabled);
    assert.ok(activeAccounts.length >= 2);
    const sourceAcc = activeAccounts[0];
    const targetAcc = activeAccounts[1];
    const nowIso = new Date().toISOString();

    await runStoreMutation(['files'], (tx) => {
      tx.objectStore('files').put({
        id: 'trashed-orphan-folder-file',
        poolId: 1,
        virtualPath: '/DeletedParent/NestedGone/stale.txt',
        name: 'stale.txt',
        sizeBytes: 512,
        mimeType: 'text/plain',
        hash: null,
        accountId: sourceAcc.id,
        driveFileId: 'drv-trashed-orphan',
        folderId: null,
        isTrashed: true,
        trashedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });

    const beforeEvac = await loadDemoState();
    assert.equal(
      beforeEvac.folders.some(
        (f) => f.virtualPath === '/DeletedParent' || f.virtualPath === '/DeletedParent/NestedGone'
      ),
      false
    );

    const evacRes = await demoFetch(`/api/accounts/${encodeURIComponent(sourceAcc.id)}/evacuate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetAccountId: targetAcc.id, keepEnabled: true }),
    });
    assert.equal(evacRes.status, 200);

    const afterEvac = await loadDemoState();
    const moved = afterEvac.files.find((f) => f.id === 'trashed-orphan-folder-file');
    assert.ok(moved);
    assert.equal(moved.accountId, targetAcc.id);
    assert.equal(moved.isTrashed, true);
    assert.equal(moved.folderId, null);
    assert.equal(
      afterEvac.folders.some(
        (f) => f.virtualPath === '/DeletedParent' || f.virtualPath === '/DeletedParent/NestedGone'
      ),
      false
    );
  });

  it('matches server and demo parsing for evacuation bodies, credentialOnlyPoolId preconditions, and jobs/:id pagination', async () => {
    await seedServerParityFixture();
    await authorizeServerFixture();
    await resetDemoState();

    const demoState = await loadDemoState();
    const demoEmptyId = 'demo-empty-parity';
    const baseDemoAcc = demoState.accounts.find((a) => a.poolId === 1 && a.authorized);
    assert.ok(baseDemoAcc);
    await runStoreMutation(['accounts'], (tx) => {
      tx.objectStore('accounts').put({
        ...baseDemoAcc,
        id: demoEmptyId,
        email: 'demo-empty-parity@example.com',
        quotaUsedBytes: 0,
        isDisabled: false,
        authorized: true,
      });
    });

    for (const suffix of ['evacuate/plan', 'evacuate'] as const) {
      const [srvEmptyRes, demoEmptyRes] = await Promise.all([
        serverApp.request(`/api/accounts/acc-2/${suffix}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '',
        }),
        demoFetch(`/api/accounts/${demoEmptyId}/${suffix}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '',
        }),
      ]);
      assert.equal(srvEmptyRes.status, 200, `server /${suffix} empty JSON body`);
      assert.equal(demoEmptyRes.status, 200, `demo /${suffix} empty JSON body`);

      const [srvBadRes, demoBadRes] = await Promise.all([
        serverApp.request(`/api/accounts/acc-2/${suffix}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{not-valid-json',
        }),
        demoFetch(`/api/accounts/${demoEmptyId}/${suffix}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{not-valid-json',
        }),
      ]);
      assert.equal(srvBadRes.status, 400, `server /${suffix} malformed JSON`);
      assert.equal(demoBadRes.status, 400, `demo /${suffix} malformed JSON`);
      assert.equal(((await srvBadRes.json()) as { code?: string }).code, 'VALIDATION_ERROR');
      assert.equal(((await demoBadRes.json()) as { code?: string }).code, 'VALIDATION_ERROR');
    }

    const noCtPlanPayload = JSON.stringify({
      removeAfter: true,
      excludeAccountIds: ['acc-2'],
    });
    const noCtDemoPlanPayload = JSON.stringify({
      removeAfter: true,
      excludeAccountIds: demoState.accounts
        .filter((a) => a.poolId === 1 && a.id !== baseDemoAcc.id)
        .map((a) => a.id)
        .concat(demoEmptyId),
    });
    const [srvNoCtPlanRes, demoNoCtPlanRes] = await Promise.all([
      serverApp.request('/api/accounts/acc-1/evacuate/plan', {
        method: 'POST',
        body: noCtPlanPayload,
      }),
      demoFetch(`/api/accounts/${encodeURIComponent(baseDemoAcc.id)}/evacuate/plan`, {
        method: 'POST',
        body: noCtDemoPlanPayload,
      }),
    ]);
    assert.equal(srvNoCtPlanRes.status, 200);
    assert.equal(demoNoCtPlanRes.status, 200);
    const srvNoCtPlan = (await srvNoCtPlanRes.json()) as { canProceed: boolean; willDisableSource: boolean };
    const demoNoCtPlan = (await demoNoCtPlanRes.json()) as { canProceed: boolean; willDisableSource: boolean };
    assert.equal(srvNoCtPlan.canProceed, false);
    assert.equal(srvNoCtPlan.willDisableSource, false);
    assert.equal(demoNoCtPlan.canProceed, false);
    assert.equal(demoNoCtPlan.willDisableSource, false);

    const [srvNoCtExecRes, demoNoCtExecRes] = await Promise.all([
      serverApp.request('/api/accounts/acc-2/evacuate', {
        method: 'POST',
        body: JSON.stringify({ keepEnabled: true, removeAfter: false, wait: true }),
      }),
      demoFetch(`/api/accounts/${demoEmptyId}/evacuate`, {
        method: 'POST',
        body: JSON.stringify({ keepEnabled: true, removeAfter: false, wait: true }),
      }),
    ]);
    assert.equal(srvNoCtExecRes.status, 200);
    assert.equal(demoNoCtExecRes.status, 200);
    const srvNoCtExec = (await srvNoCtExecRes.json()) as { removed: boolean };
    const demoNoCtExec = (await demoNoCtExecRes.json()) as { removed: boolean };
    assert.equal(srvNoCtExec.removed, false);
    assert.equal(demoNoCtExec.removed, false);

    const [srvZeroLimitRes, demoZeroLimitRes] = await Promise.all([
      serverApp.request('/api/jobs/missing-job?itemsLimit=0'),
      demoFetch('/api/jobs/missing-job?itemsLimit=0'),
    ]);
    assert.equal(srvZeroLimitRes.status, 404, 'server /api/jobs/missing-job?itemsLimit=0');
    assert.equal(demoZeroLimitRes.status, 404, 'demo /api/jobs/missing-job?itemsLimit=0');

    for (const invalidQuery of [
      '?itemsLimit=-1',
      '?itemsLimit=501',
      '?itemsLimit=abc',
      '?itemsLimit=1.5',
      '?itemsOffset=-1',
      '?itemsOffset=abc',
      '?itemsOffset=1.5',
    ]) {
      const [srvJobRes, demoJobRes] = await Promise.all([
        serverApp.request(`/api/jobs/missing-job${invalidQuery}`),
        demoFetch(`/api/jobs/missing-job${invalidQuery}`),
      ]);
      assert.equal(srvJobRes.status, 400, `server /api/jobs/missing-job${invalidQuery}`);
      assert.equal(demoJobRes.status, 400, `demo /api/jobs/missing-job${invalidQuery}`);
      assert.equal(((await srvJobRes.json()) as { code?: string }).code, 'VALIDATION_ERROR');
      assert.equal(((await demoJobRes.json()) as { code?: string }).code, 'VALIDATION_ERROR');
    }

    for (const invalidCredQuery of [
      '?credentialOnlyPoolId=',
      '?credentialOnlyPoolId=0',
      '?credentialOnlyPoolId=-1',
      '?credentialOnlyPoolId=1.5',
      '?credentialOnlyPoolId=abc',
      '?credentialOnlyPoolId=9007199254740992',
      '?credentialOnlyPoolId=1&credentialOnlyPoolId=1',
    ]) {
      const [srvBadCredRes, demoBadCredRes] = await Promise.all([
        serverApp.request(`/api/accounts/acc-2${invalidCredQuery}`, { method: 'DELETE' }),
        demoFetch(`/api/accounts/${demoEmptyId}${invalidCredQuery}`, { method: 'DELETE' }),
      ]);
      assert.equal(srvBadCredRes.status, 400, `server DELETE ${invalidCredQuery}`);
      assert.equal(demoBadCredRes.status, 400, `demo DELETE ${invalidCredQuery}`);
      const srvErr = (await srvBadCredRes.json()) as { error?: string; code?: string };
      const demoErr = (await demoBadCredRes.json()) as { error?: string; code?: string };
      assert.equal(srvErr.code, 'VALIDATION_ERROR');
      assert.equal(demoErr.code, 'VALIDATION_ERROR');
      assert.equal(srvErr.error, 'credentialOnlyPoolId must be a positive integer');
      assert.equal(demoErr.error, 'credentialOnlyPoolId must be a positive integer');
    }

    const { authPool } = await import('../../src/server/drive/core/auth.js');
    const oauthDir = path.join(env.homeDir, '.oauths');
    const writeUnauthServerCred = (id: string, poolId: number) => {
      fs.writeFileSync(
        path.join(oauthDir, `${id}.json`),
        JSON.stringify({
          installed: {
            client_id: `${id}-client`,
            client_secret: `${id}-secret`,
            redirect_uris: ['http://localhost/api/auth/callback'],
          },
        }),
        'utf8'
      );
      authPool.scan();
      authPool.setPreferredPool(id, poolId);
    };

    writeUnauthServerCred('srv-unauth-pool1', 1);
    writeUnauthServerCred('srv-unauth-trashed', 1);
    env.sqlite
      .prepare(
        `INSERT INTO accounts (id, email, display_name, pool_id, quota_limit_bytes, quota_used_bytes, sync_state)
         VALUES ('srv-unauth-trashed', 'unauth-trashed@example.com', 'Unauth Trashed', 1, 15000000000, 100, 'idle')`
      )
      .run();
    env.sqlite
      .prepare(
        `INSERT INTO files (id, pool_id, virtual_path, name, size_bytes, mime_type, account_id, drive_file_id, is_trashed)
         VALUES ('srv-unauth-trash-file', 1, '/trash.txt', 'trash.txt', 100, 'text/plain', 'srv-unauth-trashed', 'drv-ut', 1)`
      )
      .run();

    const nowIso = new Date().toISOString();
    await runStoreMutation(['accounts', 'files'], (tx) => {
      tx.objectStore('accounts').put({
        ...baseDemoAcc,
        id: 'demo-unauth-pool1',
        email: 'demo-unauth-pool1',
        authorized: false,
        poolId: 1,
        quotaLimitBytes: 0,
        quotaUsedBytes: 0,
        rootFolderId: null,
      });
      tx.objectStore('accounts').put({
        ...baseDemoAcc,
        id: 'demo-unauth-trashed',
        email: 'demo-unauth-trashed',
        authorized: false,
        poolId: 1,
        quotaLimitBytes: 0,
        quotaUsedBytes: 100,
        rootFolderId: null,
      });
      tx.objectStore('files').put({
        id: 'demo-unauth-trash-file',
        poolId: 1,
        virtualPath: '/trash.txt',
        name: 'trash.txt',
        sizeBytes: 100,
        mimeType: 'text/plain',
        hash: null,
        accountId: 'demo-unauth-trashed',
        driveFileId: 'drv-demo-ut',
        folderId: null,
        isTrashed: true,
        trashedAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    });

    const mismatchPairs: Array<[string, string, string]> = [
      ['authorized', '/api/accounts/acc-2?credentialOnlyPoolId=1', `/api/accounts/${demoEmptyId}?credentialOnlyPoolId=1`],
      ['wrong-pool', '/api/accounts/srv-unauth-pool1?credentialOnlyPoolId=2', '/api/accounts/demo-unauth-pool1?credentialOnlyPoolId=2'],
      ['trashed-file', '/api/accounts/srv-unauth-trashed?credentialOnlyPoolId=1', '/api/accounts/demo-unauth-trashed?credentialOnlyPoolId=1'],
      ['missing', '/api/accounts/does-not-exist?credentialOnlyPoolId=1', '/api/accounts/does-not-exist?credentialOnlyPoolId=1'],
    ];

    for (const [label, srvPath, demoPath] of mismatchPairs) {
      const [srvRes, demoRes] = await Promise.all([
        serverApp.request(srvPath, { method: 'DELETE' }),
        demoFetch(demoPath, { method: 'DELETE' }),
      ]);
      assert.equal(srvRes.status, 409, `server 409 mismatch (${label})`);
      assert.equal(demoRes.status, 409, `demo 409 mismatch (${label})`);
      const srvBody = (await srvRes.json()) as { error?: string; code?: string };
      const demoBody = (await demoRes.json()) as { error?: string; code?: string };
      assert.equal(srvBody.code, 'CREDENTIAL_ONLY_PRECONDITION_FAILED');
      assert.equal(demoBody.code, 'CREDENTIAL_ONLY_PRECONDITION_FAILED');
      assert.equal(srvBody.error, 'This account changed. Reopen the dialog to review it.');
      assert.equal(demoBody.error, 'This account changed. Reopen the dialog to review it.');
    }

    const [srvOkCredRes, demoOkCredRes] = await Promise.all([
      serverApp.request('/api/accounts/srv-unauth-pool1?credentialOnlyPoolId=1', { method: 'DELETE' }),
      demoFetch('/api/accounts/demo-unauth-pool1?credentialOnlyPoolId=1', { method: 'DELETE' }),
    ]);
    assert.equal(srvOkCredRes.status, 200);
    assert.equal(demoOkCredRes.status, 200);
    const srvOkCredBody = (await srvOkCredRes.json()) as { removed: boolean; filesMoved: number };
    const demoOkCredBody = (await demoOkCredRes.json()) as { removed: boolean; filesMoved: number };
    assert.equal(srvOkCredBody.removed, true);
    assert.equal(demoOkCredBody.removed, true);
    assert.equal(srvOkCredBody.filesMoved, 0);
    assert.equal(demoOkCredBody.filesMoved, 0);
    assert.equal(authPool.getRecord('srv-unauth-pool1'), undefined);
    assert.equal(
      (await loadDemoState()).accounts.some((a) => a.id === 'demo-unauth-pool1'),
      false
    );

    const [srvOmittedRes, demoOmittedRes] = await Promise.all([
      serverApp.request('/api/accounts/missing-no-precondition', { method: 'DELETE' }),
      demoFetch('/api/accounts/missing-no-precondition', { method: 'DELETE' }),
    ]);
    assert.equal(srvOmittedRes.status, 200);
    assert.equal(demoOmittedRes.status, 200);
    assert.equal(((await srvOmittedRes.json()) as { removed: boolean }).removed, true);
    assert.equal(((await demoOmittedRes.json()) as { removed: boolean }).removed, true);
  });
});
