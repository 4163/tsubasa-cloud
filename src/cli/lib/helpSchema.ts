import { MAX_SINGLE_FILE_LABEL, SAFETY_BUFFER_LABEL } from '../../shared/storageLimits.js';

export interface HelpFlagSchema {
  name: string;
  alias?: string;
  arg?: string;
  description: string;
}

export interface HelpCommandSchema {
  name: string;
  usage: string;
  description: string;
  flags?: HelpFlagSchema[];
  subcommands?: HelpCommandSchema[];
  notes?: string[];
  examples?: string[];
  destructive?: boolean;
}

export interface HelpExitCodeSchema {
  code: number;
  name: string;
  description: string;
}

export interface CliHelpSchema {
  name: string;
  schemaVersion: number;
  description: string;
  globalFlags: HelpFlagSchema[];
  exitCodes: HelpExitCodeSchema[];
  commands: HelpCommandSchema[];
}

export type ScopedCliHelpSchema =
  | CliHelpSchema
  | {
      name: string;
      schemaVersion: number;
      scope: 'command';
      command: HelpCommandSchema;
    }
  | {
      name: string;
      schemaVersion: number;
      scope: 'subcommand';
      parent: string;
      command: HelpCommandSchema;
    };

export const CLI_HELP_SCHEMA: CliHelpSchema = {
  name: 'tsubasa',
  schemaVersion: 1,
  description: 'Tsubasa headless CLI for pooled Google Drive virtual filesystem operations.',
  globalFlags: [
    { name: '--json', description: 'Emit deterministic JSON output on stdout and JSON error envelopes on stderr.' },
    { name: '--dry-run', description: 'Preview mutations and placement plans without writing changes.' },
    { name: '--yes', alias: '-y', description: 'Confirm destructive actions without interactive prompts.' },
    { name: '--quiet', alias: '-q', description: 'Suppress non-essential progress and human status output.' },
    { name: '--show-emails', description: 'Display unmasked Google account email addresses in output.' },
    { name: '--no-wait-outbox', description: 'Skip draining queued Drive outbox operations before exiting standalone mode.' },
    { name: '--pool', arg: '<id|slug|name>', description: 'Scope operation to a pool by ID, slug, or unique case-insensitive name.' },
    { name: '--server', arg: '<url>', description: 'Target a running Tsubasa HTTP server without local fallback.' },
    { name: '--local', description: 'Force direct local SQLite and Drive execution without probing HTTP.' },
    { name: '--home', arg: '<dir>', description: 'Override the Tsubasa home directory containing data/ and .oauths/.' },
    { name: '--help', alias: '-h', description: 'Show command usage and flag documentation.' },
  ],
  exitCodes: [
    { code: 0, name: 'success', description: 'Command completed without errors.' },
    { code: 1, name: 'runtime_error', description: 'Unexpected internal or runtime execution failure.' },
    { code: 2, name: 'usage_or_validation_error', description: 'Invalid arguments, ambiguous selector, or missing --yes in non-TTY mode.' },
    { code: 3, name: 'quota_or_ceiling_exceeded', description: `${SAFETY_BUFFER_LABEL} reserve headroom, ${MAX_SINGLE_FILE_LABEL} file ceiling, or 750 GB 24-hour upload cap exceeded.` },
    { code: 4, name: 'conflict_or_lock_held', description: 'Path conflict, writer lock held, pool not empty, or Share Pool read-only.' },
    { code: 5, name: 'auth_or_upstream_error', description: 'OAuth failure, Google Drive upstream error, or unreachable explicit server.' },
    { code: 6, name: 'not_found', description: 'Requested path, pool, account, job, or extension was not found.' },
  ],
  commands: [
    {
      name: 'status',
      usage: 'tsubasa status',
      description: 'Show storage pools, account counts, headroom totals, outbox health, active transport, and server runtime info.',
      notes: [
        'In HTTP mode, status includes a server object with pid, startedAt, uptimeSeconds, nodeVersion, and entrypoint from loopback GET /api/health.',
        'server is null in --local mode, over non-loopback requests, or when the server omits runtime metadata.',
      ],
    },
    {
      name: 'ls',
      usage: 'tsubasa ls [path]',
      description: 'List virtual directory entries from the local SQLite index.',
      flags: [
        { name: '--recursive', alias: '-r', description: 'List nested directories and files recursively.' },
        { name: '--limit', arg: '<n>', description: 'Maximum number of entries to return.' },
        { name: '--cursor', arg: '<afterPath>', description: 'Resume listing strictly after the given virtual path.' },
        { name: '--format', arg: '<table|json|jsonl>', description: 'Output format (default table, or json with --json).' },
      ],
      notes: [
        'Use stat <path> for recursive folder statistics, or stat <path> --drive-folders for indexed Google Drive folder IDs.',
      ],
    },
    {
      name: 'stat',
      usage: 'tsubasa stat <path> [--drive-folders]',
      description: 'Inspect indexed file metadata or recursive folder statistics.',
      flags: [
        { name: '--drive-folders', description: 'Show indexed Google Drive folder IDs and accounts for a folder.' },
      ],
      notes: [
        'File metadata includes hash and hashAlgorithm (md5, sha256, or null when unavailable or unsupported).',
        'Folder statistics include recursive active-file counts, descendant and direct subfolder counts, bytes, largest file size, and files above the single-file ceiling. Trash is excluded.',
        'Folder JSON includes file counts and bytes by account. Human output shows the number of accounts holding files.',
        'Drive folder mappings are opt-in. One virtual folder can span multiple accounts or physical Drive folders; a virtual-only folder can have none.',
        'Statistics and Drive mappings reflect the local index. --drive-folders requires a folder.',
      ],
    },
    {
      name: 'find',
      usage: 'tsubasa find [query]',
      description: 'Search indexed files and folders by substring or glob pattern.',
      flags: [
        { name: '--glob', arg: '<pattern>', description: 'Match item names or paths against a glob pattern.' },
        { name: '--path', arg: '<dir>', description: 'Restrict search to a virtual directory subtree.' },
        { name: '--account', arg: '<selector>', description: 'Filter results to files stored on one account (auto-selects its pool when --pool is omitted).' },
        { name: '--no-recursive', description: 'Search only direct children of --path.' },
        { name: '--limit', arg: '<n>', description: 'Maximum number of entries to return.' },
        { name: '--cursor', arg: '<afterPath>', description: 'Resume search strictly after the given virtual path.' },
        { name: '--format', arg: '<table|json|jsonl>', description: 'Output format.' },
      ],
      notes: [
        'Passing --account returns only files because folders have no owning account.',
        'JSON and JSONL items include hash and hashAlgorithm (md5, sha256, or null when unavailable or unsupported).',
        'When --account is passed without --pool or <slug>:/path on --path, find targets that account\'s pool automatically.',
        'Passing --account with a different explicit --pool or <slug>:/path exits 2.',
      ],
      examples: [
        'tsubasa find --account user@example.com ".rar" --json',
        'tsubasa find --pool archive --path /Music --glob "*.flac"',
      ],
    },
    {
      name: 'mkdir',
      usage: 'tsubasa mkdir <path>',
      description: 'Create a virtual directory in the local index.',
    },
    {
      name: 'mv',
      usage: 'tsubasa mv <src...> <dst>',
      description: 'Move or rename virtual files and folders within a pool or across pools.',
      flags: [
        { name: '--to-pool', arg: '<id|slug|name>', description: 'Target pool for cross-pool moves.' },
        { name: '--merge', description: 'Merge a single source folder directly into an existing destination folder instead of nesting.' },
        { name: '--conflict', arg: '<reject|skip|keep_both|overwrite>', description: 'Collision policy when moving items (default reject).' },
        { name: '--stdin', description: 'Read newline-delimited source paths from standard input.' },
        { name: '--wait', description: 'Wait for a cross-pool move job to finish (default in HTTP and local modes).' },
        { name: '--detach', description: 'Return cross-pool job ID immediately without waiting (HTTP server mode only).' },
      ],
      notes: [
        'Folder nesting follows POSIX mv rules: moving /Photos to an existing folder /Photos nests it at /Photos/Photos.',
        'To merge /Photos into an existing /Photos folder in another pool, pass --merge or target the parent folder (for example, destPool:/).',
        'Cross-pool moves wait by default and stream progress to stderr. Pass --detach in HTTP mode to return the job ID immediately.',
        'Use --dry-run to preview descendant counts, destination paths, headroom, and conflicts.',
        "Cross-pool copies and moves temporarily give target accounts reader access to each source account's whole managed pool folder, including files outside the source path. The default folder name is _Tsubasa~ Pool <N>. Revocation runs at job end; failed cleanup is reported as SHARES_NOT_REVOKED.",
        'Dry-run temporaryAccess counts describe planned source pool root sharing, not permissions already granted.',
      ],
      examples: [
        'tsubasa mv poolA:/Photos poolB:/Photos --merge --dry-run',
        'tsubasa mv /Photos --to-pool archive / --conflict skip',
      ],
    },
    {
      name: 'cp',
      usage: 'tsubasa cp <src...> <dst>',
      description: 'Copy virtual files or folders within or across pools. Source files stay in place.',
      flags: [
        { name: '--to-pool', arg: '<id|slug|name>', description: 'Choose the destination pool.' },
        { name: '--merge', description: 'Copy one source folder\'s contents into an existing non-root destination folder across pools.' },
        { name: '--conflict', arg: '<reject|skip|keep_both|overwrite>', description: 'Choose how cross-pool copies handle collisions. Defaults to reject.' },
        { name: '--stdin', description: 'Read newline-delimited source paths from standard input.' },
        { name: '--wait', description: 'Wait for the copy to finish. This is the default.' },
        { name: '--detach', description: 'Return the cross-pool job ID immediately. Requires HTTP server mode.' },
      ],
      notes: [
        'Same-pool copies run synchronously via /api/items/copy and reject --merge, --conflict, and --detach.',
        'Cross-pool copies trigger when --to-pool or a <slug>:/path destination prefix names a different pool and run as a persisted cross_pool_copy job.',
        'Without --merge, copying a folder onto an existing folder nests it inside <dst>. --merge requires one source folder and an existing non-root destination folder.',
        'Use global --dry-run to preview destination paths, conflicts, headroom, and 24-hour budget before copying.',
        'Cross-pool copies wait by default and emit cp_progress events on stderr. Pass --detach only in HTTP server mode.',
        "Cross-pool copies and moves temporarily give target accounts reader access to each source account's whole managed pool folder, including files outside the source path. The default folder name is _Tsubasa~ Pool <N>. Revocation runs at job end; failed cleanup is reported as SHARES_NOT_REVOKED.",
        'Dry-run temporaryAccess counts describe planned source pool root sharing, not permissions already granted.',
      ],
      examples: [
        'tsubasa cp poolA:/Photos poolB:/Photos --merge --dry-run',
        'tsubasa cp /Photos --to-pool archive / --conflict skip --detach',
      ],
    },
    {
      name: 'rm',
      usage: 'tsubasa rm <paths...>',
      description: 'Move virtual files or folders to trash, or delete permanently.',
      destructive: true,
      flags: [
        { name: '--permanent', description: 'Permanently delete from Drive and SQLite (requires --yes in non-TTY mode).' },
        { name: '--stdin', description: 'Read newline-delimited virtual paths from standard input.' },
      ],
    },
    {
      name: 'upload',
      usage: 'tsubasa upload <local-path...|-> <remote-path>',
      description: 'Upload local files or directories with MD5 verification and resumable chunks over 5 MiB.',
      flags: [
        { name: '--recursive', alias: '-r', description: 'Upload a local directory tree recursively.' },
        { name: '--conflict', arg: '<reject|replace|keep_both|skip>', description: 'Collision policy for existing target paths.' },
        { name: '--chunk-size', arg: '<bytes>', description: '256 KiB-aligned chunk size for resumable uploads (default 8 MiB).' },
        { name: '--concurrency', arg: '<n>', description: 'Concurrent uploads keeping chunkSize * concurrency <= 32 MiB.' },
        { name: '--size', arg: '<bytes>', description: 'Required exact byte length when reading a single file from stdin (-).' },
        { name: '--progress-interval', arg: '<ms|s>', description: 'Progress tick interval in ms or s (default 1000ms with --json, 150ms on TTY; 0 disables intermediate ticks).' },
      ],
      notes: [
        'On UPLOAD_ABORTED (499) or JOB_NOT_ACTIVE (409), automatic recovery checks GET /api/jobs/:id before probing. It proceeds only when the returned status is running or paused with SESSION_EXPIRED.',
        'Failed local resumable uploads include jobId, offsetBytes, totalBytes, and resumeCommand in error.details when the job can be resumed.',
      ],
    },
    {
      name: 'download',
      usage: 'tsubasa download <remote-path...> [-o <path>] [--zip] [--concurrency <n>] [--keep-going]',
      description: 'Download files, folders, or ZIP archives with preflight collision checks, .part resume, and hash verification.',
      flags: [
        { name: '--output', alias: '-o', arg: '<path>', description: 'Local destination file, directory, or - for stdout.' },
        { name: '--recursive', alias: '-r', description: 'Accepted as a no-op; folders always download recursively.' },
        { name: '--stdin', description: 'Read newline-delimited remote paths from standard input with an optional destination.' },
        { name: '--zip', description: 'Stream selected items as a single ZIP archive from the server without Range resume.' },
        { name: '--concurrency', arg: '<n>', description: 'Concurrent file downloads in rolling FIFO order (default 1, max 8).' },
        { name: '--keep-going', description: 'Continue downloading remaining queued files after an item fails.' },
        { name: '--verify-only', description: 'Verify existing local files against indexed size and MD5/SHA-256 without downloading or writing sidecars.' },
        { name: '--progress-interval', arg: '<ms|s>', description: 'Progress tick interval in ms or s (default 1000ms with --json, 150ms on TTY; 0 disables intermediate ticks).' },
      ],
      notes: [
        'Prefer -o / --output <path> (including -o -). Without -o / --output, the last positional becomes the local destination whenever two or more positionals are passed (so `download /a /b` writes `/a` to local `/b`; pass `.` or `-o` for multiple sources). --stdin [destination] rejects combining -o with a positional destination.',
        'Omitted destination writes ./<filename> for a file or ./<folder-name>/ (./<pool-slug>/ for /) for a folder. An existing directory, trailing / or \\, multiple sources, or --stdin writes into that directory for ordinary downloads.',
        'Planning checks destination collisions (including .part/.part.meta.json sidecars and case-folding on win32/darwin) before writing, rejects collisions with exit 4 and details.conflicts, deduplicates exact (poolId, fileId, destPath) entries, and materializes empty remote folders (reported as folderCount).',
        '--zip requires one pool and rejects pool root /, --verify-only, --keep-going, and --concurrency > 1 (exit 2). POST /api/items/download prepares a ticket and GET streams the ZIP. Default filenames follow the frontend (<name>.zip, <folder>.zip, or Tsubasa~ Download <timestamp>.zip). Explicit destinations may name a file even with multiple sources or --stdin; disk writes use a unique sibling temp file and atomic rename, overwriting an explicit destination.',
        '--zip - refuses TTY stdout and --json (exit 2). Ordinary stdout (-) only allows one remote file without --json.',
        'A full-sized destination with a matching MD5/SHA-256 is skipped. Other file downloads write <dest>.part and <dest>.part.meta.json, resume matching .part files via HTTP Range, verify size and hash, then atomically replace <dest>.',
        'Interrupted file streams retry twice after 250ms and 500ms. Exhausted upstream failures exit 5 with preserved partial-file details and a rerun hint. Stdout and --zip streams do not retry.',
        '--concurrency runs 1..8 workers with strict FIFO dispatch and returns files[] in input order. Default fail-fast stops admitting new items after a failure and settles active siblings. Multi-task failures exit with the lowest failed queueIndex code plus details { requested, succeeded, skipped, failed, notStarted, failures }; single-task downloads preserve original per-file error details. Multi-worker TTY renders one aggregate progress line; SIGINT/SIGTERM aborts cleanly (130/143).',
        '--verify-only requires a supported indexed checksum and an existing local file. A missing file exits 6. Missing or unsupported checksums and size or hash mismatches exit 1. It cannot be combined with stdout (-) or --zip.',
        'With --json, stderr emits NDJSON download_dispatched, download_start, download_progress, download_retry, download_complete (transfer-phase average, kept before verify), verify_*, download_item_complete (status: downloaded|skipped), and download_item_failed with zero-based queueIndex and queueTotal count. --zip emits archive_start, archive_progress, and archive_complete.',
      ],
      examples: [
        'tsubasa download archive:/Photos/cat.jpg -o ./cat.jpg',
        'tsubasa download archive:/Photos archive:/Notes -o ./bundle --concurrency 4 --keep-going --json',
        'tsubasa download archive:/Photos -o ./photos.zip --zip',
        'tsubasa download archive:/Photos --zip -o - > ./photos.zip',
        'tsubasa download archive:/Docs/readme.txt -o -',
        'tsubasa download archive:/Backup.rar /mnt/downloads --verify-only --json',
      ],
    },
    {
      name: 'export',
      usage: 'tsubasa export [flags]',
      description: 'Export canonical Tsubasa catalog entities as JSON, streaming JSONL, or single-entity CSV.',
      flags: [
        { name: '--preset', arg: '<minimal|standard|full>', description: 'Entity set and field detail preset (default standard).' },
        { name: '--include', arg: '<entities>', description: "Comma-separated entities, for example 'folders,files'. Repeat --include to add entities." },
        { name: '--entity', arg: '<name>', description: 'Single entity required when using --format csv or --fields.' },
        { name: '--fields', arg: '<cols>', description: "Comma-separated columns, for example 'id,name' (requires single --entity)." },
        { name: '--format', arg: '<json|jsonl|csv>', description: 'Output format (default json; csv requires --entity).' },
        { name: '--account', arg: '<selector>', description: 'Filter export to a single account.' },
        { name: '--path', arg: '<prefix>', description: 'Filter folders and files to a virtual path prefix.' },
        { name: '--trashed', arg: '<exclude|include|only>', description: 'Trashed file filter (default exclude).' },
      ],
    },
    {
      name: 'audit',
      usage: 'tsubasa audit [--local|--remote] [--pool <id|slug|name>]',
      description: 'Verify local SQLite integrity, quota drift, and outbox health, or run remote Drive discrepancy scan.',
      flags: [
        { name: '--local', description: 'Run read-only local SQLite integrity and quota audit (default).' },
        { name: '--remote', description: 'Run remote Google Drive discrepancy scan.' },
        { name: '--account', arg: '<selector>', description: 'Limit --remote audit to one account.' },
        { name: '--refresh', description: 'Refresh remote Drive scan cache instead of reusing cached results (--remote only).' },
      ],
      notes: [
        'Pass --pool <id|slug|name> to isolate local or remote audit results to one pool.',
        'Place --local before `audit` to force standalone transport without HTTP probing (for example, `tsubasa --local audit --remote`).',
      ],
    },
    {
      name: 'dupes',
      usage: 'tsubasa dupes [--by hash|name-size]',
      description: 'Find duplicate files by indexed content hash or identical name and byte size.',
      flags: [
        { name: '--by', arg: '<hash|name-size>', description: 'Deduplication key (default hash).' },
      ],
    },
    {
      name: 'pool',
      usage: 'tsubasa pool <action>',
      description: 'Manage storage pools, slugs, display order, and over-ceiling rebalancing.',
      subcommands: [
        { name: 'list', usage: 'tsubasa pool list', description: 'List storage pools ordered by sort_order.' },
        { name: 'show', usage: 'tsubasa pool show <id|slug|name>', description: 'Show pool details, headroom, and member accounts.' },
        {
          name: 'create',
          usage: 'tsubasa pool create <name> [--slug <slug>]',
          description: 'Create a new storage pool.',
          flags: [{ name: '--slug', arg: '<slug>', description: 'Explicit non-numeric slug for the pool.' }],
        },
        {
          name: 'rename',
          usage: 'tsubasa pool rename <id|slug|name> <new-name> [--slug <new-slug>]',
          description: 'Rename a pool while preserving its slug unless --slug is passed.',
          flags: [{ name: '--slug', arg: '<new-slug>', description: 'Explicitly update the pool slug.' }],
        },
        { name: 'delete', usage: 'tsubasa pool delete <id|slug|name>', description: 'Delete an empty storage pool.', destructive: true },
        { name: 'reorder', usage: 'tsubasa pool reorder <slugs...>', description: 'Set the sort_order of all standard storage pools.' },
        {
          name: 'rebalance',
          usage: 'tsubasa pool rebalance [pool] [--account <selector>]',
          description: `Move files off over-ceiling accounts exceeding the ${SAFETY_BUFFER_LABEL} safety reserve.`,
          flags: [{ name: '--account', arg: '<selector>', description: 'Restrict rebalance to one over-ceiling account.' }],
        },
      ],
    },
    {
      name: 'account',
      usage: 'tsubasa account <action>',
      description: 'Manage connected Google Drive accounts, quota headroom, evacuation, and pool assignment.',
      subcommands: [
        {
          name: 'list',
          usage: 'tsubasa account list',
          description: 'List connected Google Drive accounts.',
          notes: [
            'EMPTY and canSwitchPool cover empty-only moves. MOVE and movePoolMode report empty, with-files, share-pool, or requires-auth.',
            'movePoolMode is derived locally. Run account move-pool --dry-run to check live blockers such as conflicts, outbox rows, or remote changes.',
          ],
        },
        {
          name: 'show',
          usage: 'tsubasa account show <account>',
          description: 'Show quota, 24-hour transfer stats, and sync state for an account.',
          notes: [
            'Empty (Switch) and canSwitchPool cover empty-only moves. Move Pool and movePoolMode report empty, with-files, share-pool, or requires-auth.',
            'Run account move-pool --dry-run before moving a populated account to verify live blockers.',
          ],
        },
        {
          name: 'quota',
          usage: 'tsubasa account quota <account> [--refresh]',
          description: `Display strict ${SAFETY_BUFFER_LABEL} reserve headroom, optionally refreshing live from Drive.`,
          flags: [{ name: '--refresh', description: 'Fetch live storageQuota from Google Drive before displaying.' }],
        },
        { name: 'enable', usage: 'tsubasa account enable <account>', description: 'Enable an account for new file placements.' },
        { name: 'disable', usage: 'tsubasa account disable <account>', description: 'Disable new placements on an account while keeping reads active.' },
        {
          name: 'evacuate',
          usage: 'tsubasa account evacuate <account> [--to <account>] [--keep-enabled] [--wait|--detach]',
          description: 'Move all stored files off an account onto another pool member via a persisted job.',
          destructive: true,
          flags: [
            { name: '--to', arg: '<account>', description: 'Move files only to this active account in the same pool.' },
            { name: '--keep-enabled', description: 'Keep the source account enabled for new placements after evacuation.' },
            { name: '--wait', description: 'Wait for evacuation completion with stderr progress (default in HTTP and local modes).' },
            { name: '--detach', description: 'Queue evacuation and return jobId immediately (HTTP mode only).' },
          ],
          notes: [
            'By default, evacuation disables the source account so new uploads do not land on it. Pass --keep-enabled to leave it enabled.',
            'Waits by default in both HTTP and local modes. Pass --detach in HTTP mode to return the job ID immediately.',
            'Use --dry-run to preview item count, total bytes, receiving account headroom, and path-length checks.',
          ],
          examples: [
            'tsubasa account evacuate acc_12345678 --to acc_87654321 --keep-enabled --dry-run',
            'tsubasa account evacuate acc_12345678 --detach',
          ],
        },
        {
          name: 'move-pool',
          usage: 'tsubasa account move-pool <account...>|--from-pool <pool>|--stdin --to <pool> [--with-files|--evacuate]',
          description: 'Move one account, multiple accounts, or a whole pool to another pool, optionally carrying files or evacuating them first.',
          flags: [
            { name: '--to', arg: '<id|slug|name>', description: 'Destination storage pool.' },
            { name: '--from-pool', arg: '<id|slug|name>', description: 'Move every account currently in this source pool. Cannot combine with positional accounts or --stdin.' },
            { name: '--stdin', description: 'Read newline-delimited account selectors from standard input.' },
            { name: '--with-files', description: 'Carry indexed files, including trash, into the destination pool on the same account.' },
            { name: '--evacuate', description: 'If populated, leave files on other source-pool accounts and disable each moved account before moving it.' },
          ],
          notes: [
            'Pass one account to keep the single-account JSON shape. Pass multiple accounts, --from-pool, or --stdin for a batch summary.',
            'Global --pool and TSUBASA_POOL never trigger a pool-wide move. Pass --from-pool explicitly.',
            'Without either option, only empty accounts can move. EMPTY no and canSwitchPool: false cover this empty-only mode. Check MOVE and movePoolMode in account list, then preview with --dry-run.',
            '--with-files keeps file IDs, paths, trash state, and each account enabled or disabled as before. Matching folder paths merge. File and folder conflicts block the move, including across accounts from different source pools.',
            '--with-files requires two standard pools and authorized, fully synced accounts. Resolve external changes, pending Drive operations, active or paused transfers, and in-flight uploads first. Share Pools cannot receive accounts.',
            '--evacuate needs receiving capacity and daily transfer budget on other active accounts in the source pool. When no active receiver remains in a source pool, --evacuate is blocked; use --with-files instead. Empty accounts move without evacuation.',
            'A completed --dry-run exits 0 even when blocked. Inspect canMove and blockedReason. Batch execution checks pre-flight blockers before moving any account and stops on the first failure with moved, failed, and remaining details.',
            'When all files leave a source-pool folder or nested subfolder, --with-files prunes that empty folder from the source pool.',
            'If interrupted after the Drive root rename, retry the same --with-files command to reconcile the move.',
            'An account already in the destination pool is unchanged, including when either option is supplied.',
          ],
          examples: [
            'tsubasa account move-pool acc_12345678 --to archive --with-files --dry-run --json',
            'tsubasa account move-pool --from-pool recordings --to main --with-files --dry-run --json',
            'tsubasa account move-pool --from-pool recordings --to main --with-files',
            'tsubasa account move-pool acc_12345678 --to archive --evacuate --dry-run',
          ],
        },
        {
          name: 'remove',
          usage: 'tsubasa account remove <account> [--evacuate] [--wait|--detach]',
          description: 'Unlink an account (requires --evacuate --yes when the account still holds files).',
          destructive: true,
          flags: [
            { name: '--evacuate', description: 'Evacuate stored files before removing the account.' },
            { name: '--wait', description: 'Wait for evacuation and removal to finish (default in HTTP and local modes).' },
            { name: '--detach', description: 'Queue evacuation and removal and return jobId immediately (HTTP mode only).' },
          ],
        },
      ],
    },
    {
      name: 'job',
      usage: 'tsubasa job <action>',
      description: 'Inspect, pause, resume, and cancel persisted transfer and evacuation jobs.',
      subcommands: [
        {
          name: 'list',
          usage: 'tsubasa job list [--kind <kind>] [--status <status>] [--limit <n>]',
          description: 'List persisted transfer jobs and live in-memory OAuth cold sync jobs.',
          flags: [
            { name: '--kind', arg: '<kind>', description: 'Filter jobs by kind (upload, import_drive, cross_pool_move, cross_pool_copy, account_evacuate, oauth_cold_sync).' },
            { name: '--status', arg: '<status>', description: 'Filter jobs by status.' },
            { name: '--limit', arg: '<n>', description: 'Maximum number of jobs to return (1-500).' },
          ],
          notes: [
            'Table output formats paused rows as paused (<pauseReason>) when pauseReason is set.',
          ],
        },
        {
          name: 'status',
          usage: 'tsubasa job status <job-id> [--follow] [--progress-interval <ms|s>] [--limit <n>] [--offset <n>] [--status <status>|--failed]',
          description: 'Show per-target account totals, failed items, byte progress, and paginated job items.',
          flags: [
            { name: '--follow', alias: '-f', description: 'Poll lightweight job summaries until the job reaches a terminal state.' },
            { name: '--progress-interval', arg: '<ms|s>', description: 'Polling interval when using --follow (default 1000ms).' },
            { name: '--limit', arg: '<n>', description: 'Maximum item rows to return (0-500, default 100).' },
            { name: '--offset', arg: '<n>', description: 'Zero-based item offset for pagination (default 0).' },
            { name: '--status', arg: '<status>', description: 'Filter returned item rows by status.' },
            { name: '--failed', description: 'Shorthand for --status failed.' },
          ],
          notes: [
            'Snapshot mode exits 0 for any existing job. With --follow, exit code reflects terminal status and exits nonzero on failed, paused, cancelled, or completed jobs with unrevoked temporary shares (SHARES_NOT_REVOKED).',
            "Item JSON includes expectedHash, verifiedHash, and verifiedHashSource. verifiedHashSource is 'drive_md5' when Drive returned the destination MD5, 'not_observed' with verifiedHash: null when omitted, or null for legacy or unverified rows with unknown provenance.",
          ],
        },
        {
          name: 'pause',
          usage: 'tsubasa job pause <job-id>',
          description: 'Pause an active resumable upload or Drive import job.',
          notes: [
            'Supports upload and import_drive jobs; other job kinds exit 4 with JOB_NOT_PAUSABLE.',
            'Idempotent on already paused or completed jobs; failed or cancelled jobs exit 4 with JOB_NOT_ACTIVE.',
            'Pausing an import_drive job checkpoints progress and revokes temporary Drive shares while keeping completed files for job resume.',
            'Use HTTP server mode to pause another live process; standalone --local mode hits WRITER_LOCK_HELD (exit 4) while the writer lock is held.',
          ],
        },
        {
          name: 'resume',
          usage: 'tsubasa job resume <job-id> [--wait|--detach]',
          description: 'Resume an interrupted or paused upload, cross-pool move or copy, evacuation, or Drive import job and retry failed items or unrevoked shares.',
          flags: [
            { name: '--wait', description: 'Wait for the resumed job to finish (default in HTTP and local modes).' },
            { name: '--detach', description: 'Resume asynchronously in HTTP server mode.' },
          ],
          notes: [
            'Resuming a completed cross-pool transfer, evacuation, or Drive import retries outstanding temporary-share cleanup without copying completed files again.',
            'Retry persisted cross_pool_copy and cross_pool_move failures with job resume <job-id> after the rolling 24-hour budget resets. If placement rejected before job creation, rerun cp or mv.',
            'Manual job pause is not supported for cross_pool_copy or cross_pool_move jobs.',
            'Paused job failures use structured errorCode first: DAILY_TRANSFER_CAP exits 3 with a 24h reset hint; TARGET_STORAGE_EXCEEDED and INSUFFICIENT_STORAGE exit 3 with storage hints; rate-limit codes (DRIVE_RATE_LIMITED, SHARE_RATE_LIMITED, SHARING_RATE_LIMIT_EXCEEDED, SOURCE_QUOTA_EXCEEDED) exit 5 with retry hints; SOURCE_AUTH_REQUIRED exits 5; SHARES_NOT_REVOKED, SERVER_RESTART_RECOVERY, and USER_PAUSED exit 4.',
          ],
        },
        { name: 'cancel', usage: 'tsubasa job cancel <job-id>', description: 'Cancel an active or paused job and revoke temporary Drive shares.', destructive: true },
      ],
    },
    {
      name: 'trash',
      usage: 'tsubasa trash <action>',
      description: 'Inspect, restore, or permanently purge trashed virtual items.',
      subcommands: [
        { name: 'list', usage: 'tsubasa trash list', description: 'List items currently in the virtual trash.' },
        {
          name: 'restore',
          usage: 'tsubasa trash restore <ids...> [--stdin]',
          description: 'Restore trashed items back to their virtual paths.',
          flags: [
            { name: '--stdin', description: 'Read newline-delimited item IDs from standard input.' },
          ],
        },
        { name: 'purge', usage: 'tsubasa trash purge', description: 'Permanently delete all trashed items in the active pool.', destructive: true },
      ],
    },
    {
      name: 'share',
      usage: 'tsubasa share <action>',
      description: 'Manage Share Pool links or grant a service account Viewer or Editor access to Drive folders.',
      subcommands: [
        {
          name: 'grant-viewer',
          usage: 'tsubasa share grant-viewer --stdin [--json] (--dry-run | --yes)',
          description: 'Share existing Drive folders with one service account as Viewer, without email notifications.',
          flags: [{ name: '--stdin', description: 'Read a JSON object with serviceAccountEmail, targets and optional expectedPlanKey.' }],
          notes: [
            'Each target needs an absolute path and a pool or account selector. An account limits the selection to that account.',
            'The whole Drive subtree is shared, including unindexed and future files. / selects existing pool roots.',
            'Preview with --dry-run. Pass its planKey as expectedPlanKey with --yes to reject changed selections.',
            'Stderr shows folder progress as text or, with --json, as folder_viewer_progress NDJSON events. Use --quiet to hide progress.',
            'Confirmed grants remain in place after a partial failure. Retry the same selection to reuse them.',
          ],
        },
        {
          name: 'grant-editor',
          usage: 'tsubasa share grant-editor --stdin [--json] (--dry-run | --yes)',
          description: 'Grant a service account Editor access to existing Drive folders without email notifications.',
          flags: [{ name: '--stdin', description: 'Read one JSON object with serviceAccountEmail, targets and, for live grants, expectedPlanKey.' }],
          notes: [
            'Each target needs an absolute path and a pool or account selector. An account limits the selection to that account.',
            'Editors can modify the whole Drive subtree, including unindexed and future files. / selects existing pool roots.',
            'Preview with --dry-run. Review the folder IDs, set expectedPlanKey to the Editor preview planKey and run with --yes.',
            'Only direct Editor grants without an expiry are reused. Resolve conflicting permissions in Drive or use another service account.',
            'With --json, stderr emits folder_editor_progress NDJSON events. Use --quiet to hide progress.',
            'Confirmed grants remain after partial failure. Preview again before retrying.',
          ],
        },
        { name: 'list', usage: 'tsubasa share list', description: 'List active Share Pool links.' },
        { name: 'clear', usage: 'tsubasa share clear', description: 'Clear all items and links from the Share Pool.', destructive: true },
      ],
    },
    {
      name: 'outbox',
      usage: 'tsubasa outbox <action>',
      description: 'Inspect, retry, or drop queued asynchronous Drive metadata mutations.',
      subcommands: [
        {
          name: 'list',
          usage: 'tsubasa outbox list [--status <pending|processing|failed|dead>] [--account <selector>] [--limit <n>]',
          description: 'List queued Drive outbox entries.',
          flags: [
            { name: '--status', arg: '<pending|processing|failed|dead>', description: 'Filter entries by status.' },
            { name: '--account', arg: '<selector>', description: 'Restrict listing to one account.' },
            { name: '--limit', arg: '<n>', description: 'Maximum entries to return (1-1000).' },
          ],
        },
        {
          name: 'retry',
          usage: 'tsubasa outbox retry [--account <selector>]',
          description: 'Schedule failed outbox entries for immediate retry.',
          flags: [{ name: '--account', arg: '<selector>', description: 'Restrict retry to one account.' }],
        },
        {
          name: 'drop',
          usage: 'tsubasa outbox drop [id] [--account <selector>] [--force]',
          description: 'Drop dead and failed outbox rows (or pending rows with --force).',
          destructive: true,
          flags: [
            { name: '--account', arg: '<selector>', description: 'Restrict drop to one account (cannot be combined with [id]).' },
            { name: '--force', description: 'Allow dropping pending outbox rows (run sync cold afterwards).' },
          ],
        },
      ],
    },
    {
      name: 'sync',
      usage: 'tsubasa sync <action>',
      description: 'Synchronize local SQLite state with remote Google Drive changes.',
      subcommands: [
        {
          name: 'delta',
          usage: 'tsubasa sync delta [account] [--account <selector>]',
          description: 'Fetch incremental changes using stored Drive changes.list tokens.',
          flags: [
            { name: '--account', arg: '<selector>', description: 'Target a specific account (cannot be combined with positional [account]).' },
          ],
        },
        {
          name: 'cold',
          usage: 'tsubasa sync cold [account] [--account <selector>]',
          description: 'Run a full metadata crawl to reconcile the local SQLite index.',
          flags: [
            { name: '--account', arg: '<selector>', description: 'Target a specific account (cannot be combined with positional [account]).' },
          ],
        },
      ],
    },
    {
      name: 'auth',
      usage: 'tsubasa auth <action>',
      description: 'Verify or add Google Drive OAuth credentials.',
      subcommands: [
        { name: 'check', usage: 'tsubasa auth check [account]', description: 'Verify local OAuth credentials and authorization status read-only.' },
        {
          name: 'add',
          usage: 'tsubasa auth add <cred.json> [--no-browser]',
          description: 'Import OAuth credentials and authorize via ephemeral loopback OAuth.',
          flags: [{ name: '--no-browser', description: 'Print the authorization URL without opening a browser.' }],
        },
      ],
    },
    {
      name: 'db',
      usage: 'tsubasa db <action>',
      description: 'Perform local SQLite database maintenance.',
      subcommands: [
        { name: 'backup', usage: 'tsubasa db backup <dest-path>', description: 'Create an online WAL-safe SQLite backup via sqlite.backup().' },
      ],
    },
    {
      name: 'ext',
      usage: 'tsubasa ext <list|<name>> [args...]',
      description: 'Discover and execute manifest-declared extensions under extensions/<name>/.',
      subcommands: [
        { name: 'list', usage: 'tsubasa ext list', description: 'List extensions discovered from extensions/<name>/manifest.json.' },
        { name: '<name>', usage: 'tsubasa ext <name> [args...]', description: 'Execute an extension with verbatim trailing arguments.' },
      ],
    },
    {
      name: 'import',
      usage: 'tsubasa import <action>',
      description: 'Authorize external source Drive accounts, import Drive folders into a storage pool, and manage source tokens.',
      subcommands: [
        {
          name: 'auth',
          usage: 'tsubasa import auth --source-auth <cred.json> [--mode copy|stream] [--no-browser]',
          description: 'Authorize an external source Google Drive account and cache its token in data/source-tokens/.',
          flags: [
            { name: '--source-auth', arg: '<cred.json>', description: 'External source OAuth client credentials file.' },
            { name: '--mode', arg: '<copy|stream>', description: 'OAuth scope mode: drive (copy) or drive.readonly (stream).' },
            { name: '--no-browser', description: 'Print source OAuth URL without launching a browser and allow pasting callback code/URL on TTY.' },
          ],
          notes: [
            'Runs without acquiring data/tsubasa.writer.lock in standalone --local mode.',
            'Source tokens live in data/source-tokens/, separate from connected account tokens in .oauths/. One OAuth client JSON can authorize different accounts.',
            'Reuses valid cached tokens immediately. With --json, emits a source_auth_url NDJSON event on stderr while polling.',
          ],
        },
        {
          name: 'drive',
          usage: 'tsubasa import drive <folderIdOrUrl> --dest <path> --source-auth <cred.json>',
          description: 'Import an external Google Drive folder tree with MD5 verification and multi-day 750 GB resume.',
          flags: [
            { name: '--dest', arg: '<path>', description: "Folder that receives the source folder's contents directly. The source folder itself is not recreated; include its name in the path to keep it." },
            { name: '--source-auth', arg: '<cred.json>', description: 'External source OAuth client credentials file.' },
            { name: '--mode', arg: '<copy|stream>', description: 'Transfer mode: temporary folder shares (copy) or streaming (stream).' },
            { name: '--conflict', arg: '<skip|reject|replace|keep_both>', description: 'Collision policy (default skip).' },
            { name: '--items-limit', arg: '<n>', description: 'Maximum preview items returned when combined with --dry-run (default 20; 0 for summary only).' },
            { name: '--idempotency-key', arg: '<key>', description: 'Client idempotency key for safe retries (auto-generated UUID when omitted).' },
            { name: '--progress-interval', arg: '<ms|s>', description: 'Polling interval when waiting for import completion (default 1000ms).' },
            { name: '--no-browser', description: 'Print source OAuth URL without launching a browser.' },
            { name: '--wait', description: 'Wait for the import job to finish (default in HTTP and local modes).' },
            { name: '--detach', description: 'Start import and return jobId immediately (HTTP mode only).' },
            { name: '--clear-source-tokens', description: 'Clear cached external source OAuth tokens before importing (or alone to clear all).' },
          ],
          notes: [
            'Source folder children land directly inside --dest (does not create an outer subfolder named after the source folder).',
            'Source files stay untouched. Accounts already connected to another standard pool can serve as an import source; overlapping active or paused import_drive jobs still block another import.',
            'For already-indexed folders across pools, use tsubasa cp --to-pool (or tsubasa cp srcPool:/path destPool:/path) instead of import drive.',
            'Plan and start never open interactive OAuth consent; run tsubasa import auth when authorization is required.',
            '--mode copy uses full Drive scope and temporary sharing; --mode stream uses readonly scope.',
            'Source tokens live in data/source-tokens/, separate from connected account tokens in .oauths/.',
            'Always starts asynchronously (wait: false) and polls GET /api/jobs/:id?summary=1 in both HTTP and --local modes.',
            'For multi-hour imports, run against a live Tsubasa server with --detach and monitor progress with tsubasa job status <job-id> --follow.',
            'On SIGINT/SIGTERM in HTTP mode, detaches cleanly without stopping the server job. In --local mode, pauses and checkpoints the job and revokes temporary shares.',
          ],
          examples: [
            'tsubasa import drive <folderIdOrUrl> --dest archive:/Imports/Archive --source-auth cred.json --detach',
          ],
        },
        {
          name: 'tokens',
          usage: 'tsubasa import tokens <list|clear> [--key <key>] [--email <email>] [--client-id <id>]',
          description: 'List or clear cached external source OAuth tokens in data/source-tokens/.',
          flags: [
            { name: '--key', arg: '<cacheKey>', description: 'Clear only the cached token matching this cache key (clear only).' },
            { name: '--email', arg: '<email>', description: 'Clear cached tokens matching this email address (clear only).' },
            { name: '--client-id', arg: '<clientId>', description: 'Clear cached tokens matching this OAuth client ID (clear only).' },
          ],
          notes: [
            'Lists and clears only data/source-tokens/. Connected account tokens in .oauths/ are separate and untouched.',
            'Clearing cached tokens while an import job is active or paused can cause SOURCE_AUTH_REQUIRED when resuming.',
          ],
        },
      ],
    },
    {
      name: 'plan',
      usage: 'tsubasa plan <upload|import-drive> [args...]',
      description: 'Simulate upload or external Drive import placement without writing changes.',
      subcommands: [
        { name: 'upload', usage: 'tsubasa plan upload <local-path> <remote-path>', description: 'Thin alias for upload --dry-run.' },
        {
          name: 'import-drive',
          usage: 'tsubasa plan import-drive <folderIdOrUrl> --dest <path> --source-auth <cred.json> [--items-limit <n>]',
          description: 'Thin alias for import drive --dry-run.',
          flags: [
            { name: '--items-limit', arg: '<n>', description: 'Maximum preview items returned (default 20; 0 for summary only).' },
          ],
          notes: [
            'Source folder children land directly inside --dest (does not create an outer subfolder named after the source folder).',
            'Never opens interactive OAuth consent; run tsubasa import auth first if authorization is required.',
            'Source tokens live in data/source-tokens/, separate from connected account tokens in .oauths/.',
            'For already-indexed folders across pools, use tsubasa cp --to-pool --dry-run instead of plan import-drive.',
          ],
        },
      ],
    },
  ],
};

export function resolveHelpSchema(
  commandName?: string,
  subcommandName?: string
): ScopedCliHelpSchema {
  if (commandName) {
    const matched = CLI_HELP_SCHEMA.commands.find((c) => c.name === commandName);
    if (matched) {
      if (subcommandName && matched.subcommands) {
        const sub = matched.subcommands.find((s) => s.name === subcommandName);
        if (sub) {
          return {
            name: CLI_HELP_SCHEMA.name,
            schemaVersion: CLI_HELP_SCHEMA.schemaVersion,
            scope: 'subcommand',
            parent: matched.name,
            command: sub,
          };
        }
      }
      return {
        name: CLI_HELP_SCHEMA.name,
        schemaVersion: CLI_HELP_SCHEMA.schemaVersion,
        scope: 'command',
        command: matched,
      };
    }
  }
  return CLI_HELP_SCHEMA;
}

export function serializeHelpSchema(pretty = false): string {
  return JSON.stringify(CLI_HELP_SCHEMA, null, pretty ? 2 : undefined);
}

export function serializeScopedHelpSchema(
  commandName?: string,
  subcommandName?: string,
  pretty = false
): string {
  return JSON.stringify(resolveHelpSchema(commandName, subcommandName), null, pretty ? 2 : undefined);
}
