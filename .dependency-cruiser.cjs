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
        pathNot: ['^src/client/api\\.ts$', '^src/client/demo/'],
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
        path: ['^src/client/api\\.ts$', '^src/client/demo/'],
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
