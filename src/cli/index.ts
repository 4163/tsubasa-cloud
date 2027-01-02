#!/usr/bin/env node
import {
  parseGlobalArgs,
  type CliContext,
  type CommandHandler,
  type GlobalFlags,
} from './context.js';
import { createCliTransport, createProbeOnlyTransport } from './transport.js';
import { CliError, EXIT_CODES, formatCliError, toCliErrorEnvelope } from './lib/errors.js';
import {
  CLI_HELP_SCHEMA,
  serializeScopedHelpSchema,
  type HelpCommandSchema,
  type HelpFlagSchema,
} from './lib/helpSchema.js';
import { handleStatus } from './commands/files/status.js';
import { handleLs, handleStat, handleFind } from './commands/files/browse.js';
import { handleMkdir, handleCp, handleRm } from './commands/files/mutate.js';
import { handleMv } from './commands/files/move.js';
import { handlePool } from './commands/pools.js';
import { handleAccount } from './commands/accounts/index.js';
import { handleTrash } from './commands/trash.js';
import { handleSync } from './commands/sync.js';
import { handleOutbox } from './commands/outbox.js';
import { checkGrantServer, folderGrantRole, handleShare } from './commands/share.js';
import { handleAudit, handleDupes } from './commands/audit.js';
import { handleDb } from './commands/db.js';
import { runAuthCommand } from './commands/auth.js';
import { handleExport } from './commands/export.js';
import { handleExt } from './commands/ext.js';
import { handleDownload, parseDownloadArgs } from './commands/download.js';
import { handleUpload, handlePlanUpload } from './commands/upload.js';
import { handleJob } from './commands/jobs.js';
import { handleImport, handlePlanImportDrive } from './commands/import.js';

async function handlePlan(ctx: CliContext, args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h') {
    throw new CliError('USAGE_ERROR', 'Usage: tsubasa plan <upload|import-drive> [args...]', {
      exitCode: EXIT_CODES.USAGE,
    });
  }
  if (sub === 'upload') {
    await handlePlanUpload(ctx, args.slice(1));
    return;
  }
  if (sub === 'import-drive') {
    await handlePlanImportDrive(ctx, args.slice(1));
    return;
  }
  throw new CliError('USAGE_ERROR', `Unknown plan subcommand '${sub}'. Expected: upload, import-drive.`, {
    exitCode: EXIT_CODES.USAGE,
  });
}

const COMMAND_HANDLERS: Record<string, CommandHandler> = {
  status: handleStatus,
  ls: handleLs,
  stat: handleStat,
  find: handleFind,
  mkdir: handleMkdir,
  mv: handleMv,
  cp: handleCp,
  rm: handleRm,
  upload: handleUpload,
  download: handleDownload,
  export: handleExport,
  ext: handleExt,
  job: handleJob,
  import: handleImport,
  plan: handlePlan,
  pool: handlePool,
  account: handleAccount,
  trash: handleTrash,
  sync: handleSync,
  outbox: handleOutbox,
  share: handleShare,
  audit: handleAudit,
  dupes: handleDupes,
  db: handleDb,
  auth: runAuthCommand,
};

function isWriteCommand(command: string, subArgs: readonly string[], flags: GlobalFlags): boolean {
  if (flags.dryRun) {
    return false;
  }

  const sub = subArgs[0];
  switch (command) {
    case 'status':
    case 'ls':
    case 'stat':
    case 'find':
    case 'audit':
    case 'dupes':
    case 'export':
    case 'plan':
    case 'db':
      return false;

    case 'download':
      return !parseDownloadArgs(subArgs, flags.json).verifyOnly;

    case 'mkdir':
    case 'mv':
    case 'cp':
    case 'rm':
    case 'upload':
      return true;

    case 'job':
      return sub === 'resume' || sub === 'cancel' || sub === 'pause';

    case 'pool':
      return (
        sub === 'create' ||
        sub === 'rename' ||
        sub === 'delete' ||
        sub === 'reorder' ||
        sub === 'rebalance'
      );

    case 'account':
      if (sub === 'quota') {
        return subArgs.includes('--refresh');
      }
      return (
        sub === 'enable' ||
        sub === 'disable' ||
        sub === 'evacuate' ||
        sub === 'move-pool' ||
        sub === 'remove'
      );

    case 'trash':
      return sub === 'restore' || sub === 'purge';

    case 'outbox':
      return sub === 'retry' || sub === 'drop';

    case 'share':
      return sub === 'clear' || folderGrantRole(sub) !== undefined;

    case 'sync':
      return sub === 'delta' || sub === 'cold';

    case 'auth':
      return sub === 'add';

    case 'import':
      if (sub === 'drive') {
        return true;
      }
      if (sub === 'tokens') {
        return subArgs[1] === 'clear';
      }
      return false;

    default:
      return false;
  }
}

function formatHelpFlagLines(flags: readonly HelpFlagSchema[]): string[] {
  const labels = flags.map((flag) => [flag.name, flag.alias, flag.arg].filter(Boolean).join(' '));
  const width = Math.max(28, ...labels.map((label) => label.length + 2));
  return flags.map((flag, idx) => `  ${labels[idx].padEnd(width)} ${flag.description}`);
}

function renderCommandSchemaHelp(cmd: HelpCommandSchema): string {
  const lines = [cmd.usage, '', cmd.description];

  if (cmd.flags && cmd.flags.length > 0) {
    lines.push('', 'Flags:');
    lines.push(...formatHelpFlagLines(cmd.flags));
  }

  if (cmd.subcommands && cmd.subcommands.length > 0) {
    const usageWidth = Math.max(42, ...cmd.subcommands.map((sub) => sub.usage.length + 2));
    lines.push('', 'Subcommands:');
    for (const sub of cmd.subcommands) {
      lines.push(`  ${sub.usage.padEnd(usageWidth)} ${sub.description}`);
    }
    lines.push('', `Run \`tsubasa ${cmd.name} <subcommand> --help\` for subcommand flags and notes.`);
  }

  if (cmd.notes && cmd.notes.length > 0) {
    lines.push('', 'Notes:');
    for (const note of cmd.notes) {
      lines.push(`  - ${note}`);
    }
  }

  if (cmd.examples && cmd.examples.length > 0) {
    lines.push('', 'Examples:');
    for (const example of cmd.examples) {
      lines.push(`  ${example}`);
    }
  }

  lines.push('', 'Run `tsubasa --help` for global flags and all commands.');
  return `${lines.join('\n')}\n`;
}

function renderHumanHelp(commandName?: string, subcommandName?: string): string {
  if (commandName) {
    const matched = CLI_HELP_SCHEMA.commands.find((c) => c.name === commandName);
    if (matched) {
      if (subcommandName && matched.subcommands) {
        const sub = matched.subcommands.find((s) => s.name === subcommandName);
        if (sub) {
          return renderCommandSchemaHelp(sub);
        }
      }
      return renderCommandSchemaHelp(matched);
    }
  }

  const lines: string[] = [
    `${CLI_HELP_SCHEMA.name} - ${CLI_HELP_SCHEMA.description}`,
    '',
    'Usage:',
    '  tsubasa [global-flags] <command> [args...]',
    '',
    'Global flags:',
    ...formatHelpFlagLines(CLI_HELP_SCHEMA.globalFlags),
  ];

  lines.push('', 'Commands:');
  for (const cmd of CLI_HELP_SCHEMA.commands) {
    lines.push(`  ${cmd.name.padEnd(16)} ${cmd.description}`);
  }

  lines.push('', 'Exit codes:');
  for (const ec of CLI_HELP_SCHEMA.exitCodes) {
    lines.push(`  ${String(ec.code).padEnd(4)} ${ec.name.padEnd(28)} ${ec.description}`);
  }

  return `${lines.join('\n')}\n`;
}

function isMutatingJobCommand(
  command: string,
  subArgs: readonly string[],
  flags: GlobalFlags
): boolean {
  if (flags.dryRun) {
    return false;
  }
  const sub = subArgs[0];
  return (
    (command === 'import' && sub === 'drive') ||
    (command === 'job' && (sub === 'resume' || sub === 'pause' || sub === 'cancel'))
  );
}

function shouldAttachSignals(command: string, subArgs: readonly string[]): boolean {
  const sub = subArgs[0];
  return (
    command === 'download' ||
    (command === 'import' && (sub === 'drive' || sub === 'auth')) ||
    (command === 'plan' && sub === 'import-drive') ||
    (command === 'job' && sub === 'resume') ||
    (command === 'job' && sub === 'status' && (subArgs.includes('--follow') || subArgs.includes('-f')))
  );
}

function writeInterruptedOutput(
  flags: { json: boolean; quiet: boolean; showEmails: boolean },
  exitCode: 130 | 143,
  richErr?: CliError
): void {
  if (richErr && (richErr.details !== null || richErr.hint !== null)) {
    const formatted = formatCliError(richErr, { json: flags.json, showEmails: flags.showEmails });
    if (flags.json) {
      const envelope = toCliErrorEnvelope(richErr, { showEmails: flags.showEmails });
      process.stderr.write(
        `${JSON.stringify({ ok: false, error: { ...envelope.error, exitCode } })}\n`
      );
      return;
    }
    process.stderr.write(formatted.text);
    return;
  }
  if (flags.json) {
    const envelope = toCliErrorEnvelope(
      new CliError('INTERRUPTED', 'Interrupted.', { exitCode: EXIT_CODES.RUNTIME }),
      { showEmails: flags.showEmails }
    );
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: { ...envelope.error, exitCode } })}\n`
    );
    return;
  }
  if (!flags.quiet) {
    process.stderr.write('Interrupted.\n');
  }
}

async function main(): Promise<void> {
  let flagsForErrors: { json: boolean; quiet: boolean; showEmails: boolean } = {
    json: false,
    quiet: false,
    showEmails: false,
  };
  let interruptedExitCode: 130 | 143 | null = null;
  let folderGrant = false;
  let detachSignals: (() => void) | undefined;

  try {
    const { flags, args, argPositions } = parseGlobalArgs(process.argv.slice(2));
    flagsForErrors = {
      json: flags.json,
      quiet: flags.quiet,
      showEmails: flags.showEmails,
    };

    if (flags.help || args.length === 0) {
      if (flags.json) {
        process.stdout.write(`${serializeScopedHelpSchema(args[0], args[1], true)}\n`);
      } else {
        process.stdout.write(renderHumanHelp(args[0], args[1]));
      }
      return;
    }

    const [command, ...subArgs] = args;
    const role = command === 'share' ? folderGrantRole(subArgs[0]) : undefined;
    if (role) {
      folderGrant = true;
      flagsForErrors.showEmails = false;
      checkGrantServer(flags.server?.trim() || process.env.TSUBASA_API_URL?.trim(), role);
      if (process.argv.slice(2).some(arg => arg.includes('@'))) {
        throw new CliError('USAGE_ERROR', 'Pass the recipient and account selectors through --stdin.');
      }
    }
    const handler = COMMAND_HANDLERS[command];
    if (!handler) {
      throw new CliError(
        'USAGE_ERROR',
        `Unknown command '${command}'.`,
        {
          exitCode: EXIT_CODES.USAGE,
          hint: "Run 'tsubasa --help' to list available commands.",
        }
      );
    }

    let signal: AbortSignal | undefined;
    if (shouldAttachSignals(command, subArgs)) {
      const shutdownController = new AbortController();
      const handleSignal = (exitCode: 130 | 143) => {
        if (interruptedExitCode !== null) {
          process.exit(exitCode);
        }
        interruptedExitCode = exitCode;
        shutdownController.abort(
          new CliError('INTERRUPTED', 'Interrupted.', { exitCode: EXIT_CODES.RUNTIME })
        );
      };
      const onSigInt = () => handleSignal(130);
      const onSigTerm = () => handleSignal(143);
      process.on('SIGINT', onSigInt);
      process.on('SIGTERM', onSigTerm);
      detachSignals = () => {
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
      };
      signal = shutdownController.signal;
    }

    const transport =
      command === 'ext' || command === 'db'
        ? await createProbeOnlyTransport({
            homeDir: flags.home,
            server: flags.server,
            local: flags.local,
            skipServerProbe: command === 'db',
          })
        : await createCliTransport({
            homeDir: flags.home,
            server: flags.server,
            local: flags.local,
            write: isWriteCommand(command, subArgs, flags),
            recoverOrphanedJobs: isMutatingJobCommand(command, subArgs, flags),
            noWaitOutbox: flags.noWaitOutbox,
            json: flags.json,
            quiet: folderGrant || flags.quiet,
            signal,
          });

    const ctx: CliContext = {
      flags,
      argPositions: argPositions.slice(1),
      transport,
      stdout: process.stdout,
      stderr: process.stderr,
      isTTY: Boolean(process.stdin.isTTY),
      signal,
    };

    try {
      await handler(ctx, subArgs);
    } finally {
      await transport.close();
    }

    if (interruptedExitCode !== null) {
      writeInterruptedOutput(flagsForErrors, interruptedExitCode);
      process.exitCode = interruptedExitCode;
    }
  } catch (err) {
    if (interruptedExitCode !== null) {
      const richErr = err instanceof CliError && err.code === 'INTERRUPTED' ? err : undefined;
      writeInterruptedOutput(flagsForErrors, interruptedExitCode, richErr);
      process.exitCode = interruptedExitCode;
      return;
    }
    const safeError = folderGrant && err instanceof CliError && err.code === 'WRITER_LOCK_HELD'
      ? new CliError('WRITER_LOCK_HELD', 'Another process holds the writer lock. Retry after it finishes.')
      : err;
    const formatted = formatCliError(safeError, flagsForErrors);
    process.stderr.write(formatted.text);
    process.exitCode = formatted.exitCode;
  } finally {
    detachSignals?.();
  }
}

void main();
