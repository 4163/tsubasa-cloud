/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-client-to-server',
      severity: 'error',
      comment:
        'Call the backend through src/client/api.ts (hc<AppType>). Put shared DTOs in src/shared/domainTypes.ts.',
      from: {
        path: '^src/client/',
        pathNot: '^src/client/api\\.ts$',
      },
      to: {
        path: '^src/server/',
      },
    },
    {
      name: 'no-client-to-server-runtime',
      severity: 'error',
      comment:
        'Call the backend through src/client/api.ts (hc<AppType>). Put shared DTOs in src/shared/domainTypes.ts.',
      from: {
        path: '^src/client/api\\.ts$',
      },
      to: {
        path: '^src/server/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'no-demo-subpath-imports',
      severity: 'error',
      comment:
        'Keep demo code behind src/client/api.ts or demo/backdrop.ts so Vite strips it from standard builds.',
      from: {
        pathNot: '^src/client/demo/',
      },
      to: {
        path: '^src/client/demo/',
        pathNot: ['^src/client/demo/index\\.ts$', '^src/client/demo/backdrop\\.ts$'],
      },
    },
    {
      name: 'no-googleapis-outside-drive',
      severity: 'error',
      comment:
        'Only src/server/drive/ may import googleapis. Expose a typed helper from drive/ instead.',
      from: {
        pathNot: '^src/server/drive/',
      },
      to: {
        path: '^node_modules/googleapis(/|$)',
      },
    },
    {
      // ext.ts currently imports context.ts, which has a type-only edge to transport.ts,
      // so ext.ts uses a direct ban here until context.ts drops that edge in Phase 2.
      name: 'no-cli-ext-sqlite-or-lock',
      severity: 'error',
      comment:
        'tsubasa ext must never open SQLite, hold the writer lock, or import src/server/. Use src/shared/ or CLI subprocesses.',
      from: {
        path: '^src/cli/(commands/ext|lib/extensions)\\.ts$',
      },
      to: {
        path: '^(src/server/db/|src/server/lock(\\.ts|/)?|node_modules/better-sqlite3(/|$)|src/cli/transport\\.ts$)',
      },
    },
    {
      name: 'no-cli-extensions-reachable-sqlite-or-lock',
      severity: 'error',
      comment:
        'tsubasa ext must never open SQLite, hold the writer lock, or import src/server/. Use src/shared/ or CLI subprocesses.',
      from: {
        path: '^src/cli/lib/extensions\\.ts$',
      },
      to: {
        path: '^(src/server/db/|src/server/lock(\\.ts|/)?|node_modules/better-sqlite3(/|$))',
        reachable: true,
      },
    },
    {
      name: 'no-electron-forbidden-deps',
      severity: 'error',
      comment:
        'Share desktop IPC/auth types via src/shared/desktop.ts; load the server dynamically in serverHost.ts.',
      from: {
        path: '^src/electron/',
      },
      to: {
        path: '^(src/client/|node_modules/googleapis(/|$)|node_modules/better-sqlite3(/|$))',
      },
    },
    {
      name: 'no-electron-static-server-entry',
      severity: 'error',
      comment:
        'Share desktop IPC/auth types via src/shared/desktop.ts; load the server dynamically in serverHost.ts.',
      from: {
        path: '^src/electron/',
      },
      to: {
        path: '^src/server/index\\.ts$',
        dynamic: false,
      },
    },
    {
      name: 'no-electron-server-entry-outside-host',
      severity: 'error',
      comment:
        'Share desktop IPC/auth types via src/shared/desktop.ts; load the server dynamically in serverHost.ts.',
      from: {
        path: '^src/electron/',
        pathNot: '^src/electron/serverHost\\.ts$',
      },
      to: {
        path: '^src/server/index\\.ts$',
        dynamic: true,
      },
    },
    {
      name: 'no-imports-from-electron',
      severity: 'error',
      comment:
        'Share desktop IPC/auth types via src/shared/desktop.ts; load the server dynamically in serverHost.ts.',
      from: {
        pathNot: '^src/electron/',
      },
      to: {
        path: '^src/electron/',
      },
    },
    {
      name: 'no-shared-imports-from-layers',
      severity: 'error',
      comment:
        'src/shared/ is the leaf contract layer and must not import from server, client, cli, or electron.',
      from: {
        path: '^src/shared/',
      },
      to: {
        path: '^src/(server|client|cli|electron)/',
      },
    },
    {
      name: 'no-server-db-upward-imports',
      severity: 'error',
      comment:
        'Keep the server DAG acyclic (shared -> db -> storage -> drive -> routes -> app). Move shared helpers to src/shared/.',
      from: {
        path: '^src/server/db/',
      },
      to: {
        path: '^src/server/(storage|drive|routes)/',
      },
    },
    {
      name: 'no-server-storage-upward-imports',
      severity: 'error',
      comment:
        'src/server/storage/ owns domain math and SQLite queries free of Drive or HTTP. Inject callbacks or move orchestration to routes/ or drive/.',
      from: {
        path: '^src/server/storage/',
      },
      to: {
        path: '^src/server/(drive|routes)/',
      },
    },
    {
      name: 'no-cli-lib-to-server',
      severity: 'error',
      comment:
        'src/cli/lib/ must not import src/server/. Move shared pure helpers to src/shared/ or route server access through src/cli/transport.ts.',
      from: {
        path: '^src/cli/lib/',
      },
      to: {
        path: '^src/server/',
      },
    },
  ],
  options: {
    doNotFollow: {
      path: ['node_modules'],
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: 'tsconfig.json',
    },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default', 'types'],
      mainFields: ['module', 'main', 'types', 'typings'],
    },
    reporterOptions: {
      text: {
        highlightFocused: true,
      },
    },
  },
};
