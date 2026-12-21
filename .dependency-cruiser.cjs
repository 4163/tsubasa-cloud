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
      name: 'no-client-api-to-server-internals',
      severity: 'error',
      comment: 'Only the AppType import from src/server/app.ts belongs in src/client/api.ts.',
      from: { path: '^src/client/api\\.ts$' },
      to: { path: '^src/server/', pathNot: '^src/server/app\\.ts$' },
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
        path: '^src/server/app\\.ts$',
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
      name: 'no-demo-index-outside-api',
      severity: 'error',
      comment:
        'Keep demo code behind src/client/api.ts or demo/backdrop.ts so Vite strips it from standard builds.',
      from: {
        pathNot: '^(src/client/demo/|src/client/api\\.ts$)',
      },
      to: {
        path: '^src/client/demo/index\\.ts$',
      },
    },
    {
      name: 'no-demo-backdrop-outside-shell',
      severity: 'error',
      comment:
        'Keep demo code behind src/client/api.ts or demo/backdrop.ts so Vite strips it from standard builds.',
      from: {
        pathNot: '^(src/client/demo/|src/client/main\\.tsx$|src/client/shell/App\\.tsx$)',
      },
      to: {
        path: '^src/client/demo/backdrop\\.ts$',
      },
    },
    {
      name: 'no-demo-to-ui-or-react',
      severity: 'error',
      comment:
        'src/client/demo/ modules except backdrop.ts must stay free of React, api.ts, hooks, primitives, features, and shell imports.',
      from: {
        path: '^src/client/demo/',
        pathNot: '^src/client/demo/backdrop\\.ts$',
      },
      to: {
        path: '^(node_modules/react(/|$)|node_modules/react-dom(/|$)|src/client/(api\\.ts$|hooks/|primitives/|features/|shell/))',
      },
    },
    {
      name: 'no-demo-leaf-upward',
      severity: 'error',
      comment:
        'Lower src/client/demo/ modules must not import handlers/ or transport.ts.',
      from: {
        path: '^src/client/demo/',
        pathNot: '^src/client/demo/(handlers/|transport\\.ts$|index\\.ts$)',
      },
      to: {
        path: '^src/client/demo/(handlers/|transport\\.ts$)',
      },
    },
    {
      name: 'no-demo-handler-cross-imports',
      severity: 'error',
      comment:
        'Sibling src/client/demo/handlers/ modules may import only handlers/shared.ts; handlers/index.ts aggregates them.',
      from: {
        path: '^src/client/demo/handlers/',
        pathNot: '^src/client/demo/handlers/index\\.ts$',
      },
      to: {
        path: '^src/client/demo/handlers/',
        pathNot: '^src/client/demo/handlers/shared\\.ts$',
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
      name: 'no-cli-ext-to-server-or-transport',
      severity: 'error',
      comment:
        'tsubasa ext must never open SQLite, hold the writer lock, or import src/server/. Use src/shared/ or CLI subprocesses.',
      from: {
        path: '^src/cli/(commands/ext|lib/extensions)\\.ts$',
      },
      to: {
        path: '^(src/server/|node_modules/better-sqlite3(/|$)|src/cli/transport\\.ts$)',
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
      name: 'no-electron-preload-runtime-local-imports',
      severity: 'error',
      comment:
        'Sandboxed Electron preloads must not have runtime imports from src/electron/ or src/shared/. Share IPC types via type-only src/shared/desktop.ts.',
      from: {
        path: '^src/electron/(preload|trayPreload)\\.ts$',
      },
      to: {
        path: '^src/(electron|shared)/',
        dependencyTypesNot: ['type-only'],
      },
    },
    {
      name: 'no-electron-paths-electron-dep',
      severity: 'error',
      comment: 'src/electron/paths.ts is a pure Node module and must not import electron.',
      from: {
        path: '^src/electron/paths\\.ts$',
      },
      to: {
        path: '^node_modules/electron(/|$)',
      },
    },
    {
      name: 'no-electron-circular',
      severity: 'error',
      comment: 'src/electron/ must remain strictly acyclic.',
      from: {
        path: '^src/electron/',
      },
      to: {
        path: '^src/electron/',
        circular: true,
      },
    },
    {
      name: 'no-static-server-internals-in-hosts',
      severity: 'error',
      comment: 'Only paths, lock, and ports may load before the host chooses a server.',
      from: { path: '^src/(electron/serverHost|cli/transport)\\.ts$' },
      to: {
        path: '^src/server/',
        pathNot: '^src/server/(paths|lock|ports)\\.ts$',
        dynamic: false,
      },
    },
    {
      name: 'no-electron-server-outside-host',
      severity: 'error',
      comment: 'Only src/electron/serverHost.ts may import server modules. Share IPC types via src/shared/desktop.ts.',
      from: {
        path: '^src/electron/',
        pathNot: '^src/electron/serverHost\\.ts$',
      },
      to: {
        path: '^src/server/',
      },
    },
    {
      name: 'no-electron-dynamic-server-internals',
      severity: 'error',
      comment: 'Load the embedded server through src/server/index.ts.',
      from: { path: '^src/electron/serverHost\\.ts$' },
      to: {
        path: '^src/server/',
        pathNot: '^src/server/index\\.ts$',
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
      name: 'no-imports-from-cli',
      severity: 'error',
      comment: 'Move utilities shared with the CLI into src/shared/.',
      from: { path: '^src/(client|server|electron)/' },
      to: { path: '^src/cli/' },
    },
    {
      name: 'no-server-to-client',
      severity: 'error',
      comment: 'Keep UI code out of the server. Share contracts through src/shared/.',
      from: { path: '^src/server/' },
      to: { path: '^src/client/' },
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
      name: 'no-shared-circular',
      severity: 'error',
      comment: 'Shared modules must remain acyclic.',
      from: { path: '^src/shared/' },
      to: { path: '^src/shared/', circular: true },
    },
    {
      name: 'no-server-domain-to-entry',
      severity: 'error',
      comment: 'Server domains and routes must not import the app or server entry point.',
      from: { path: '^src/server/(db|storage|drive|routes)/' },
      to: { path: '^src/server/(app|index)\\.ts$' },
    },
    {
      name: 'no-drive-to-routes',
      severity: 'error',
      comment: 'HTTP routes call Drive operations. Keep HTTP concerns out of Drive.',
      from: { path: '^src/server/drive/' },
      to: { path: '^src/server/routes/' },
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
      name: 'no-cli-to-server-outside-transport',
      severity: 'error',
      comment:
        'Only src/cli/transport.ts may bridge to src/server/. Use src/cli/transport.ts or src/shared/ instead.',
      from: {
        path: '^src/cli/',
        pathNot: '^src/cli/transport\\.ts$',
      },
      to: {
        path: '^src/server/',
      },
    },
    {
      name: 'no-cli-transport-dynamic-server-internals',
      severity: 'error',
      comment: 'The CLI may lazily import only db/index, db/init, drive/core/auth, drive/outbox/worker, and app.',
      from: { path: '^src/cli/transport\\.ts$' },
      to: {
        path: '^src/server/',
        pathNot: '^src/server/(db/index|db/init|drive/core/auth|drive/outbox/worker|app)\\.ts$',
        dynamic: true,
      },
    },
    {
      name: 'no-cli-commands-cross-imports',
      severity: 'error',
      comment:
        'CLI command modules must not cross-import sibling commands. Extract shared logic into src/cli/context.ts or src/cli/lib/.',
      from: {
        path: '^src/cli/commands/',
        pathNot: '^src/cli/commands/accounts/index\\.ts$',
      },
      to: {
        path: '^src/cli/commands/',
      },
    },
    {
      name: 'no-cli-accounts-index-non-evacuate-commands',
      severity: 'error',
      comment:
        'src/cli/commands/accounts/index.ts may import only src/cli/commands/accounts/evacuate.ts within src/cli/commands/.',
      from: {
        path: '^src/cli/commands/accounts/index\\.ts$',
      },
      to: {
        path: '^src/cli/commands/',
        pathNot: '^src/cli/commands/accounts/evacuate\\.ts$',
      },
    },
    {
      name: 'no-cli-lib-upward',
      severity: 'error',
      comment:
        'src/cli/lib/ must not import src/cli/commands/, src/cli/index.ts, or src/cli/transport.ts.',
      from: {
        path: '^src/cli/lib/',
      },
      to: {
        path: '^(src/cli/commands/|src/cli/index\\.ts$|src/cli/transport\\.ts$)',
      },
    },
    {
      name: 'no-cli-to-client-or-electron',
      severity: 'error',
      comment: 'src/cli/ must not import src/client/ or src/electron/.',
      from: {
        path: '^src/cli/',
      },
      to: {
        path: '^src/(client|electron)/',
      },
    },
    {
      name: 'no-cli-circular',
      severity: 'error',
      comment: 'src/cli/ must remain strictly acyclic.',
      from: {
        path: '^src/cli/',
      },
      to: {
        path: '^src/cli/',
        circular: true,
      },
    },
    {
      name: 'no-drive-core-upward',
      severity: 'error',
      comment: 'drive/core/ is the L0 foundation and must not import higher drive domains.',
      from: {
        path: '^src/server/drive/core/',
      },
      to: {
        path: '^src/server/drive/(outbox|accounts|operations|discrepancies|sync|transfers|share|jobs)/',
      },
    },
    {
      name: 'no-drive-outbox-upward',
      severity: 'error',
      comment: 'drive/outbox/ (L1) may import only drive/core/ and drive/outbox/.',
      from: {
        path: '^src/server/drive/outbox/',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/(core|outbox)/',
      },
    },
    {
      name: 'no-drive-accounts-forbidden',
      severity: 'error',
      comment: 'drive/accounts/ (L2) may import only drive/core/, drive/accounts/, and drive/outbox/queue.ts.',
      from: {
        path: '^src/server/drive/accounts/',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/(core/|accounts/|outbox/queue\\.ts$)',
      },
    },
    {
      name: 'no-drive-operations-forbidden',
      severity: 'error',
      comment: 'drive/operations/ (L2) may import only drive/core/, drive/outbox/, and drive/operations/.',
      from: {
        path: '^src/server/drive/operations/',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/(core|outbox|operations)/',
      },
    },
    {
      name: 'no-drive-discrepancies-forbidden',
      severity: 'error',
      comment: 'drive/discrepancies/ (L3) may import only drive/core/, drive/outbox/, drive/operations/db.ts, and drive/discrepancies/.',
      from: {
        path: '^src/server/drive/discrepancies/',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/(core/|outbox/|discrepancies/|operations/db\\.ts$)',
      },
    },
    {
      name: 'no-drive-discrepancy-cache-deps',
      severity: 'error',
      comment: 'drive/discrepancies/cache.ts may import only drive/discrepancies/types.ts within drive/ to keep the graph acyclic.',
      from: {
        path: '^src/server/drive/discrepancies/cache\\.ts$',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/discrepancies/types\\.ts$',
      },
    },
    {
      name: 'no-drive-sync-forbidden',
      severity: 'error',
      comment: 'drive/sync/ (L4) may import only drive/core/, drive/outbox/, drive/accounts/, drive/discrepancies/cache.ts, and drive/sync/.',
      from: {
        path: '^src/server/drive/sync/',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/(core/|outbox/|accounts/|sync/|discrepancies/cache\\.ts$)',
      },
    },
    {
      name: 'no-drive-transfers-forbidden',
      severity: 'error',
      comment: 'drive/transfers/ (L4) may import only drive/core/, drive/outbox/, drive/operations/db.ts, and drive/transfers/.',
      from: {
        path: '^src/server/drive/transfers/',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/(core/|outbox/|transfers/|operations/db\\.ts$)',
      },
    },
    {
      name: 'no-drive-share-forbidden',
      severity: 'error',
      comment: 'drive/share/ (L4) may import only drive/core/, drive/outbox/, drive/accounts/, drive/operations/db.ts, and drive/share/.',
      from: {
        path: '^src/server/drive/share/',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/(core/|outbox/|accounts/|share/|operations/db\\.ts$)',
      },
    },
    {
      name: 'no-drive-jobs-forbidden',
      severity: 'error',
      comment: 'drive/jobs/ (L5) may import only drive/core/, drive/outbox/, drive/operations/db.ts, drive/discrepancies/cache.ts, and allowed drive/jobs/ helpers.',
      from: {
        path: '^src/server/drive/jobs/',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/(core/|outbox/|jobs/|operations/db\\.ts$|discrepancies/cache\\.ts$)',
      },
    },
    {
      name: 'no-drive-jobs-leaf-siblings',
      severity: 'error',
      comment: 'drive/jobs/ leaf helpers and planners must not import sibling job modules.',
      from: {
        path: '^src/server/drive/jobs/',
        pathNot: '^src/server/drive/jobs/(rebalance|recovery|accountEvacuate|crossPoolMove|importDrive)\\.ts$',
      },
      to: {
        path: '^src/server/drive/jobs/',
      },
    },
    {
      name: 'no-drive-jobs-rebalance-recovery-siblings',
      severity: 'error',
      comment: 'rebalance.ts and recovery.ts may import only drive/jobs/helpers.ts within drive/jobs/.',
      from: {
        path: '^src/server/drive/jobs/(rebalance|recovery)\\.ts$',
      },
      to: {
        path: '^src/server/drive/jobs/',
        pathNot: '^src/server/drive/jobs/helpers\\.ts$',
      },
    },
    {
      name: 'no-drive-jobs-evacuate-siblings',
      severity: 'error',
      comment: 'accountEvacuate.ts may import only helpers.ts and evacuatePlan.ts within drive/jobs/.',
      from: {
        path: '^src/server/drive/jobs/accountEvacuate\\.ts$',
      },
      to: {
        path: '^src/server/drive/jobs/',
        pathNot: '^src/server/drive/jobs/(helpers|evacuatePlan)\\.ts$',
      },
    },
    {
      name: 'no-drive-jobs-cross-pool-siblings',
      severity: 'error',
      comment: 'crossPoolMove.ts may import only helpers.ts and crossPoolMovePlan.ts within drive/jobs/.',
      from: {
        path: '^src/server/drive/jobs/crossPoolMove\\.ts$',
      },
      to: {
        path: '^src/server/drive/jobs/',
        pathNot: '^src/server/drive/jobs/(helpers|crossPoolMovePlan)\\.ts$',
      },
    },
    {
      name: 'no-drive-jobs-import-siblings',
      severity: 'error',
      comment: 'importDrive.ts may import only helpers.ts, importDriveScan.ts, and importDriveStream.ts within drive/jobs/.',
      from: {
        path: '^src/server/drive/jobs/importDrive\\.ts$',
      },
      to: {
        path: '^src/server/drive/jobs/',
        pathNot: '^src/server/drive/jobs/(helpers|importDriveScan|importDriveStream)\\.ts$',
      },
    },
    {
      name: 'no-drive-subfolders-to-root-facade',
      severity: 'error',
      comment: 'Drive domain subfolders must not import drive/index.ts or drive/debugState.ts.',
      from: {
        path: '^src/server/drive/(core|outbox|accounts|operations|discrepancies|sync|transfers|share|jobs)/',
      },
      to: {
        path: '^src/server/drive/(index|debugState)\\.ts$',
      },
    },
    {
      name: 'no-external-drive-deep-imports',
      severity: 'error',
      comment: 'Import Drive capabilities through src/server/drive/index.ts rather than domain subfolders.',
      from: {
        path: '^src/',
        pathNot: '^(src/server/drive/|src/cli/transport\\.ts$)',
      },
      to: {
        path: '^src/server/drive/',
        pathNot: '^src/server/drive/index\\.ts$',
      },
    },
    {
      name: 'no-server-circular',
      severity: 'error',
      comment: 'src/server/ must remain strictly acyclic.',
      from: {
        path: '^src/server/',
      },
      to: {
        path: '^src/server/',
        circular: true,
      },
    },
    {
      name: 'no-client-utils-forbidden-deps',
      severity: 'error',
      comment:
        'src/client/utils/ holds pure and DOM helpers with zero React, api.ts, hooks, primitives, features, or shell imports.',
      from: {
        path: '^src/client/utils/',
      },
      to: {
        path: '^(node_modules/react(/|$)|node_modules/react-dom(/|$)|src/client/(api\\.ts$|hooks/|primitives/|features/|shell/))',
      },
    },
    {
      name: 'no-client-primitives-upward',
      severity: 'error',
      comment:
        'src/client/primitives/ holds reusable base components and must not import features/, shell/, or api.ts.',
      from: {
        path: '^src/client/primitives/',
      },
      to: {
        path: '^src/client/(features/|shell/|api\\.ts$)',
      },
    },
    {
      name: 'no-client-hooks-upward',
      severity: 'error',
      comment:
        'src/client/hooks/ holds shared hooks and must not import primitives/, features/, or shell/.',
      from: {
        path: '^src/client/hooks/',
      },
      to: {
        path: '^src/client/(primitives/|features/|shell/)',
      },
    },
    {
      name: 'no-client-feature-cross-imports',
      severity: 'error',
      comment: 'Keep each feature independent of sibling features and the shell.',
      from: { path: '^src/client/features/([^/]+)/' },
      to: {
        path: '^src/client/(features/|shell/)',
        pathNot: '^src/client/features/$1/',
      },
    },
    {
      name: 'no-client-circular',
      severity: 'error',
      comment: 'src/client/ must remain strictly acyclic.',
      from: {
        path: '^src/client/',
      },
      to: {
        path: '^src/client/',
        circular: true,
      },
    },
    {
      name: 'no-vite-server-or-site-internals',
      severity: 'error',
      comment: 'Vite may use src/server/ports.ts. Keep the root and site builds independent.',
      from: { path: '^vite\\.config\\.ts$' },
      to: {
        path: '^(src/server|site/src)/',
        pathNot: '^src/server/ports\\.ts$',
        reachable: true,
      },
    },
    {
      name: 'no-root-src-to-site',
      severity: 'error',
      comment: 'Root applications must not import the standalone site.',
      from: { path: '^src/' },
      to: { path: '^site/src/' },
    },
    {
      name: 'no-site-to-root-src',
      severity: 'error',
      comment: 'site/src/ is an isolated static site and must not import root src/.',
      from: {
        path: '^site/src/',
      },
      to: {
        path: '^src/',
      },
    },
    {
      name: 'no-site-components-upward',
      severity: 'error',
      comment: 'site/src/components/ must not import site/src/pages/ or site/src/entries/.',
      from: {
        path: '^site/src/components/',
      },
      to: {
        path: '^site/src/(pages|entries)/',
      },
    },
    {
      name: 'no-site-pages-to-entries',
      severity: 'error',
      comment: 'site/src/pages/ must not import site/src/entries/.',
      from: {
        path: '^site/src/pages/',
      },
      to: {
        path: '^site/src/entries/',
      },
    },
    {
      name: 'no-site-leaf-upward',
      severity: 'error',
      comment: 'Leaf modules in site/src/*.ts must not import components/, pages/, or entries/.',
      from: {
        path: '^site/src/[^/]+\\.ts$',
      },
      to: {
        path: '^site/src/(components|pages|entries)/',
      },
    },
    {
      name: 'no-site-circular',
      severity: 'error',
      comment: 'site/src/ must remain strictly acyclic.',
      from: {
        path: '^site/src/',
      },
      to: {
        path: '^site/src/',
        circular: true,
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
