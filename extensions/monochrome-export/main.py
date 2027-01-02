import argparse
import json
import posixpath
import re
import shutil
import sys
import time

from deliverable import (
    build_source_tree,
    manifest_bytes,
    publish_manifest,
    stage_manifest,
    validate_destination,
)
from tsubasa_cli import (
    ExportError,
    cli_command,
    grant_editor,
    load_target_files,
    scrub,
    validate_grant_response,
)


VALID_PROGRESS_PHASES = ("verifying", "granting")
TTY_PROGRESS_INTERVAL_S = 0.15
NON_TTY_PROGRESS_INTERVAL_S = 1.0
RESERVED_NAMES = frozenset({"drive", "path"})
SERVICE_ACCOUNT_EMAIL_RE = re.compile(
    r"^[a-z0-9][a-z0-9._+-]*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+gserviceaccount\.com$"
)

WARNING_COPY = {
    "WHOLE_DRIVE_FOLDER": "Google Drive grants Editor access to the whole folder, including files outside Tsubasa's catalog and future contents.",
    "POOL_ROOT": "You selected the whole pool (/). All Drive folders behind it, across its accounts, will be shared with Editor access.",
}


class ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        if "--pool-dir" in message:
            message += " Expected --pool-dir POOL PATH [NAME]."
        if "--account-dir" in message:
            message += " Expected --account-dir ACCOUNT PATH [NAME]."
        raise ExportError("USAGE_ERROR", message, 2)


class DirectoryAction(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        usage = "--pool-dir POOL PATH [NAME]" if option_string == "--pool-dir" else "--account-dir ACCOUNT PATH [NAME]"
        if len(values) not in (2, 3):
            raise ExportError("USAGE_ERROR", f"Expected {usage}.", 2)
        targets = list(getattr(namespace, self.dest, None) or [])
        targets.append({
            "kind": "pool" if option_string == "--pool-dir" else "account",
            "selector": values[0],
            "path": values[1],
            "name": values[2] if len(values) == 3 else None,
        })
        setattr(namespace, self.dest, targets)


def _plural(count, singular, plural=None):
    word = singular if count == 1 else (plural if plural is not None else f"{singular}s")
    return f"{count} {word}"


def format_bytes(size):
    if size < 1024:
        return f"{size} B"
    value = float(size)
    for unit in ("KB", "MB", "GB", "TB"):
        value /= 1024.0
        if value < 1024.0 or unit == "TB":
            return f"{value:.2f} {unit}"
    return f"{value:.2f} PB"


def validate_name(name):
    if (not isinstance(name, str) or not name or name in {".", ".."} or name != name.strip(' "')
            or any(ord(ch) < 32 for ch in name) or "/" in name or "\\" in name or ":" in name):
        raise ExportError(
            "VALIDATION_ERROR",
            f"Source NAME '{name}' must be nonempty, contain no slashes, colons, or control characters, "
            "and have no leading or trailing spaces or double quotes.",
            2,
        )
    if name.casefold() in RESERVED_NAMES:
        raise ExportError(
            "VALIDATION_ERROR",
            f"Source NAME '{name}' is reserved. Choose a different name.",
            2,
        )
    return name


def parse_args(argv):
    parser = ArgumentParser(
        prog="tsubasa ext monochrome-export",
        description="Grant Editor access to Drive folders and export an archive manifest for Miss Monochrome.",
        epilog='''Preview in PowerShell:
  tsubasa ext monochrome-export `
    --pool-dir archive "/Pictures" "photos" `
    --account-dir acc_12345678 "/Extras" "extras" `
    --service-account-email robot@example.iam.gserviceaccount.com `
    --dry-run

Pass --yes (instead of --dry-run) to grant Editor access to whole folders, including future contents.
Place --dry-run, --yes, and --json after monochrome-export for extension results.
In Git Bash, set MSYS_NO_PATHCONV=1 to preserve virtual paths.''',
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    for option in ("--pool-dir", "--account-dir"):
        parser.add_argument(
            option,
            dest="targets",
            nargs="+",
            action=DirectoryAction,
            metavar="VALUE",
            help="POOL PATH [NAME]" if option == "--pool-dir" else "ACCOUNT PATH [NAME]",
        )
    parser.add_argument(
        "--service-account-email",
        required=True,
        help="Service account client_email from the bot key",
    )
    parser.add_argument(
        "-o",
        "--output",
        default="monochrome-drive-archive.json",
        help="Output manifest path (default: %(default)s)",
    )
    parser.add_argument("--force", action="store_true", help="Replace output only; never override Drive roles")
    parser.add_argument("--dry-run", action="store_true", help="Preview Editor grants and file counts without changing access or writing a file")
    parser.add_argument("--yes", action="store_true", help="Confirm granting Editor access to the selected Drive folders")
    parser.add_argument("--json", action="store_true", help="Emit JSON result on stdout and NDJSON progress on stderr")
    args = parser.parse_args(argv)

    if args.dry_run and args.yes:
        raise ExportError("VALIDATION_ERROR", "Cannot combine --dry-run with --yes.", 2)
    if not args.dry_run and not args.yes:
        raise ExportError(
            "CONFIRMATION_REQUIRED",
            "Live runs grant persistent Editor access to entire Drive folders and require --yes.",
            2,
            hint="Preview with --dry-run first, then re-run with --yes to grant Editor access and write the archive.",
        )
    if not args.targets:
        raise ExportError(
            "USAGE_ERROR",
            "Select at least one --pool-dir POOL PATH [NAME] or --account-dir ACCOUNT PATH [NAME].",
            2,
        )
    email = args.service_account_email.strip().lower()
    if not SERVICE_ACCOUNT_EMAIL_RE.fullmatch(email):
        raise ExportError("VALIDATION_ERROR", "Provide a valid .gserviceaccount.com service account email.", 2)
    args.service_account_email = email

    names = {}
    for target in args.targets:
        target["selector"] = target["selector"].strip()
        if not target["selector"]:
            raise ExportError("VALIDATION_ERROR", "Pool and account selectors must not be blank.", 2)
        raw = target["path"]
        if re.match(r"^[A-Za-z]:[\\/]", raw):
            raise ExportError(
                "VALIDATION_ERROR",
                "A Windows drive-letter path was received instead of a Drive virtual path.",
                2,
                hint="Use a quoted POSIX path such as '/Pictures'. In Git Bash set MSYS_NO_PATHCONV=1, or run in PowerShell.",
            )
        if not raw.startswith("/") or any(ord(ch) < 32 for ch in raw):
            raise ExportError("VALIDATION_ERROR", "Directory paths must be absolute POSIX virtual paths such as /Pictures.", 2)
        target["path"] = posixpath.normpath("/" + raw.replace("\\", "/").lstrip("/"))
        if target["name"] is None:
            if target["path"] == "/":
                raise ExportError("VALIDATION_ERROR", "`/` requires an explicit NAME, e.g. `g`.", 2)
            target["name"] = posixpath.basename(target["path"])
        validate_name(target["name"])
        key = target["name"].casefold()
        if key in names:
            raise ExportError(
                "NAME_CONFLICT",
                f"Source NAME '{target['name']}' collides with '{names[key]}'. Supply distinct explicit NAME values.",
                4,
            )
        names[key] = target["name"]
    return args


def _is_non_negative_int(value):
    return type(value) is int and value >= 0


def sanitize_progress(record, step):
    if not isinstance(record, dict) or step not in ("preview", "grant"):
        return None
    phase = record.get("phase")
    dry_run = record.get("dryRun")
    ts = record.get("ts")
    completed = record.get("completed")
    total = record.get("total")
    failed = record.get("failed")
    elapsed_ms = record.get("elapsedMs")
    idle_ms = record.get("idleMs")
    if (phase not in VALID_PROGRESS_PHASES or type(dry_run) is not bool
            or not all(_is_non_negative_int(v) for v in (ts, completed, total, failed, elapsed_ms, idle_ms))
            or completed > total or failed > completed):
        return None
    payload = {
        "ts": ts,
        "event": "folder_editor_progress",
        "step": step,
        "phase": phase,
        "dryRun": dry_run,
        "completed": completed,
        "total": total,
        "failed": failed,
        "elapsedMs": elapsed_ms,
        "idleMs": idle_ms,
    }
    if record.get("heartbeat") is True:
        payload["heartbeat"] = True
    return payload


def format_progress_line(event, dry_run_only):
    step = event["step"]
    phase = event["phase"]
    completed = event["completed"]
    total = event["total"]
    failed = event["failed"]
    if dry_run_only:
        prefix = "Preview: checking Drive folders"
    elif step == "preview":
        prefix = "Step 1 of 2 (preview): checking Drive folders"
    elif phase == "verifying":
        prefix = "Step 2 of 2 (grant): rechecking Drive folders"
    else:
        prefix = "Step 2 of 2 (grant): granting Editor access"
    line = f"{prefix} {completed}/{total}"
    if phase == "granting" and failed > 0:
        line += f", {failed} failed"
    if event.get("heartbeat") is True:
        line += f" (waiting on Drive, {int(event['idleMs'] // 1000)}s)"
    return line


class ProgressReporter:
    def __init__(self, json_mode, dry_run_only, stream=None):
        self.json_mode = json_mode
        self.dry_run_only = dry_run_only
        self.stream = sys.stderr if stream is None else stream
        self.tty = not json_mode and bool(self.stream.isatty())
        self.interval = TTY_PROGRESS_INTERVAL_S if self.tty else NON_TTY_PROGRESS_INTERVAL_S
        self.last_step = None
        self.last_phase = None
        self.last_failed = 0
        self.last_at = 0.0
        self.partial_line = False

    def report(self, raw_event, step):
        event = sanitize_progress(raw_event, step)
        if event is None:
            return
        if self.json_mode:
            print(json.dumps(event, ensure_ascii=True, separators=(",", ":")), file=self.stream, flush=True)
            return
        phase = event["phase"]
        completed = event["completed"]
        total = event["total"]
        failed = event["failed"]
        heartbeat = event.get("heartbeat") is True
        is_final = completed == total
        changed_stage = step != self.last_step or phase != self.last_phase
        failed_increased = not changed_stage and failed > self.last_failed
        now = time.monotonic()
        if (not changed_stage and completed != 0 and not is_final and not heartbeat
                and not failed_increased and (now - self.last_at) < self.interval):
            return
        if changed_stage:
            self.finish()
        self.last_step = step
        self.last_phase = phase
        self.last_failed = failed
        self.last_at = now
        line = format_progress_line(event, self.dry_run_only)
        if self.tty:
            width = max(1, shutil.get_terminal_size((80, 24)).columns - 1)
            self.stream.write(f"\r{line[:width]}\x1b[K" + ("\n" if is_final else ""))
            self.stream.flush()
            self.partial_line = not is_final
            return
        print(line, file=self.stream, flush=True)

    def finish(self):
        if self.partial_line:
            self.stream.write("\n")
            self.stream.flush()
            self.partial_line = False


def show_warnings(warnings, stream):
    for warning in warnings:
        print("Warning: " + WARNING_COPY.get(warning, warning), file=stream, flush=True)


def collect_catalog(command, targets):
    directories_by_index = {}
    directory_ids_by_index = {}
    share_counts = {}
    empty_warnings = []
    exported_at_ms = None
    total_files = 0
    total_bytes = 0

    for index, target in enumerate(targets):
        target_exported_at, pool_id, folder_rows, file_rows = load_target_files(
            command, target["kind"], target["selector"], target["path"]
        )
        if exported_at_ms is None or target_exported_at > exported_at_ms:
            exported_at_ms = target_exported_at

        directories, directory_ids, file_count, byte_count = build_source_tree(
            target["path"],
            pool_id,
            folder_rows,
            file_rows,
            include_empty_folders=target["kind"] == "pool",
        )
        directories_by_index[index] = directories
        directory_ids_by_index[index] = directory_ids
        share_counts[index] = (file_count, byte_count)
        total_files += file_count
        total_bytes += byte_count
        if file_count == 0:
            empty_warnings.append(f"Warning: '{target['name']}' matched 0 active files.")

    if total_files == 0:
        raise ExportError(
            "EMPTY_SELECTION",
            "Selected directories contain 0 active files. No Editor access was granted and no file was written.",
            4,
        )
    return exported_at_ms, directories_by_index, directory_ids_by_index, share_counts, total_files, total_bytes, empty_warnings


def export_archive(args):
    destination = validate_destination(args.output, args.force)
    command = cli_command()
    request = {
        "serviceAccountEmail": args.service_account_email,
        "targets": [{target["kind"]: target["selector"], "path": target["path"]} for target in args.targets],
    }
    progress = ProgressReporter(args.json, args.dry_run)
    try:
        preview_payload = grant_editor(
            command,
            request,
            True,
            on_progress=lambda event: progress.report(event, "preview"),
        )
        progress.finish()
        preview = validate_grant_response(preview_payload, len(args.targets), True)

        (
            exported_at_ms,
            directories_by_index,
            directory_ids_by_index,
            share_counts,
            total_files,
            total_bytes,
            empty_warnings,
        ) = collect_catalog(command, args.targets)

        warnings = list(preview["warnings"])
        if empty_warnings and "EMPTY_SOURCE" not in warnings:
            warnings.append("EMPTY_SOURCE")
        warnings.sort()

        if not args.json:
            show_warnings(preview["warnings"], sys.stderr)
            for warning in empty_warnings:
                print(scrub(warning), file=sys.stderr, flush=True)

        result = {
            "ok": True,
            "dryRun": args.dry_run,
            "output": str(destination),
            "shareCount": len(args.targets),
            "physicalFolderCount": preview["physicalFolderCount"],
            "fileCount": total_files,
            "totalBytes": total_bytes,
            "warnings": warnings,
        }
        if args.dry_run:
            result["shares"] = [
                {
                    "name": target["name"],
                    "physicalFolderCount": len(preview["mappings"][index]),
                    "fileCount": share_counts[index][0],
                    "totalBytes": share_counts[index][1],
                }
                for index, target in enumerate(args.targets)
            ]
            return result

        content = manifest_bytes(
            args.service_account_email,
            exported_at_ms,
            args.targets,
            preview["mappings"],
            directories_by_index,
            directory_ids_by_index,
        )
        temporary = stage_manifest(destination, content, args.force)
        try:
            request["expectedPlanKey"] = preview["planKey"]
            live_payload = grant_editor(
                command,
                request,
                False,
                on_progress=lambda event: progress.report(event, "grant"),
            )
            progress.finish()
            try:
                validate_grant_response(live_payload, len(args.targets), False, preview)
            except ExportError as error:
                raise ExportError(
                    error.code,
                    "Tsubasa returned an invalid or changed result after the grant call. "
                    "Editor access may have been granted; no output was published.",
                    error.exit_code,
                    hint="Run a fresh preview and retry; existing Editor access is reused.",
                ) from error
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
        publish_manifest(temporary, destination, args.force)
        return result
    finally:
        progress.finish()


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    json_mode = "--json" in argv
    try:
        result = export_archive(parse_args(argv))
        if json_mode:
            print(json.dumps(result, ensure_ascii=True))
        elif result["dryRun"]:
            for share in result["shares"]:
                print(scrub(
                    f"{share['name']}: {_plural(share['fileCount'], 'file')} across "
                    f"{_plural(share['physicalFolderCount'], 'Drive folder')} ({format_bytes(share['totalBytes'])})"
                ))
            print(
                f"Preview: {_plural(result['shareCount'], 'source')}, {_plural(result['fileCount'], 'file')} "
                f"({format_bytes(result['totalBytes'])}), {_plural(result['physicalFolderCount'], 'Drive folder')}. "
                "No access changed; no file written."
            )
            print(scrub(f"Re-run with --yes to grant Editor access and write {result['output']}."))
        else:
            print(scrub(
                f"Exported {_plural(result['shareCount'], 'source')} ({_plural(result['fileCount'], 'file')}) "
                f"backed by {_plural(result['physicalFolderCount'], 'Drive folder')} to {result['output']}."
            ))
        return 0
    except (ExportError, OSError, ValueError, TypeError, KeyError, OverflowError, UnicodeError, KeyboardInterrupt) as error:
        failure = error if isinstance(error, ExportError) else ExportError(
            "RUNTIME_ERROR",
            "Export interrupted." if isinstance(error, KeyboardInterrupt) else str(error),
        )
        envelope = {
            "ok": False,
            "error": {
                "code": failure.code,
                "message": str(failure),
                "exitCode": failure.exit_code,
                "details": failure.details,
                "hint": failure.hint,
            },
        }
        if json_mode:
            print(json.dumps(envelope, ensure_ascii=True), file=sys.stderr)
        else:
            print(f"[{failure.code}] {failure}", file=sys.stderr)
            if isinstance(failure.details, dict) and failure.details.get("recoveryPath"):
                print(scrub(f"Recovery file: {failure.details['recoveryPath']}"), file=sys.stderr)
            if failure.hint:
                print(failure.hint, file=sys.stderr)
        return failure.exit_code


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
