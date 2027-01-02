import argparse
import json
import posixpath
import re
import sys

from deliverable import manifest_bytes, publish_manifest, stage_manifest, validate_destination
from tsubasa_cli import ExportError, cli_command, grant_viewer, scrub, validate_response


WARNING_COPY = {
    "WHOLE_DRIVE_FOLDER": "Google Drive shares the whole folder, including files outside Tsubasa's catalog and future contents.",
    "POOL_ROOT": "You selected the whole pool (/). All Drive folders behind it, across its accounts, will be shared.",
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
        targets.append({"kind": "pool" if option_string == "--pool-dir" else "account",
            "selector": values[0], "path": values[1], "name": values[2] if len(values) == 3 else None})
        setattr(namespace, self.dest, targets)


def validate_name(name):
    if (not isinstance(name, str) or not name or name in {".", ".."} or name != name.strip(' "')
            or any(ord(ch) < 32 for ch in name) or "/" in name or "\\" in name):
        raise ExportError("VALIDATION_ERROR", "Virtual names must be nonempty, contain no slashes or control characters, "
            "and have no leading or trailing spaces or double quotes.", 2)
    return name


def parse_args(argv):
    parser = ArgumentParser(prog="tsubasa ext nicotine-export",
        description="Grant Viewer access to Drive folders and export shares for Nicotine+ Cloud.",
        epilog='''Preview in PowerShell:
  tsubasa ext nicotine-export `
    --pool-dir archive "/Music/Albums" `
    --account-dir acc_12345678 "/Books" "Books" `
    --service-account-email robot@example.iam.gserviceaccount.com `
    --dry-run

Remove --dry-run to share whole folders, including future contents.
Place --dry-run and --json after nicotine-export for extension results.
In Git Bash, set MSYS_NO_PATHCONV=1 to preserve virtual paths.''',
        formatter_class=argparse.RawDescriptionHelpFormatter)
    for option in ("--pool-dir", "--account-dir"):
        parser.add_argument(option, dest="targets", nargs="+", action=DirectoryAction, metavar="VALUE",
            help="POOL PATH [NAME]" if option == "--pool-dir" else "ACCOUNT PATH [NAME]")
    parser.add_argument("--service-account-email", required=True)
    parser.add_argument("--visibility", choices=("public", "buddy", "trusted"), default="public")
    parser.add_argument("-o", "--output", default="nicotine-drive-shares.json")
    parser.add_argument("--force", action="store_true", help="Replace output only; never override Drive roles")
    parser.add_argument("--dry-run", action="store_true", help="Preview sharing without granting access or writing a file")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    if not args.targets:
        raise ExportError("USAGE_ERROR", "Select at least one --pool-dir POOL PATH [NAME] or --account-dir ACCOUNT PATH [NAME].", 2)
    email = args.service_account_email.strip().lower()
    if not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise ExportError("VALIDATION_ERROR", "Provide a valid service account email.", 2)
    args.service_account_email = email
    names = set()
    for target in args.targets:
        target["selector"] = target["selector"].strip()
        if not target["selector"]:
            raise ExportError("VALIDATION_ERROR", "Pool and account selectors must not be blank.", 2)
        raw = target["path"]
        if re.match(r"^[A-Za-z]:[\\/]", raw):
            raise ExportError("VALIDATION_ERROR", "A Windows drive-letter path was received instead of a Drive virtual path.", 2,
                hint="Use a quoted POSIX path such as '/Music'. In Git Bash set MSYS_NO_PATHCONV=1, or run in PowerShell.")
        if not raw.startswith("/") or any(ord(ch) < 32 for ch in raw):
            raise ExportError("VALIDATION_ERROR", "Directory paths must be absolute POSIX virtual paths such as /Music.", 2)
        target["path"] = posixpath.normpath("/" + raw.replace("\\", "/").lstrip("/"))
        if target["name"] is None:
            if target["path"] == "/":
                raise ExportError("VALIDATION_ERROR", "Supply an explicit NAME when selecting /.", 2)
            target["name"] = posixpath.basename(target["path"])
        validate_name(target["name"])
        if target["name"].casefold() in names:
            raise ExportError("NAME_CONFLICT", "Selected directories have colliding virtual names. Supply distinct explicit NAME values.", 4)
        names.add(target["name"].casefold())
    return args


def show_warnings(warnings, stream):
    for warning in warnings:
        print("Warning: " + WARNING_COPY.get(warning, warning), file=stream, flush=True)


def export_shares(args):
    destination = validate_destination(args.output, args.force)
    command = cli_command()
    request = {"serviceAccountEmail": args.service_account_email, "targets": [
        {target["kind"]: target["selector"], "path": target["path"]} for target in args.targets]}
    preview = validate_response(grant_viewer(command, request, True), len(args.targets), True)
    content = manifest_bytes(args.service_account_email, args.targets, preview["mappings"], args.visibility)
    result = {"ok": True, "dryRun": args.dry_run, "output": str(destination),
        "shareCount": len(args.targets), "physicalFolderCount": preview["physicalFolderCount"],
        "warnings": preview["warnings"]}
    if args.dry_run:
        result["shares"] = [{"virtualName": target["name"], "visibility": args.visibility,
            "physicalFolderCount": len(preview["mappings"][index])} for index, target in enumerate(args.targets)]
        return result
    if not args.json:
        show_warnings(preview["warnings"], sys.stderr)
    temporary = stage_manifest(destination, content, args.force)
    try:
        request["expectedPlanKey"] = preview["planKey"]
        live_payload = grant_viewer(command, request, False)
        try:
            validate_response(live_payload, len(args.targets), False, preview)
        except ExportError as error:
            raise ExportError(error.code,
                "Tsubasa returned an invalid or changed result after the grant call. "
                "Viewer access may have been granted; no output was published.",
                error.exit_code, hint="Run a fresh preview and retry; existing Viewer access is reused.") from error
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise
    publish_manifest(temporary, destination, args.force)
    return result


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    json_mode = "--json" in argv
    try:
        result = export_shares(parse_args(argv))
        if json_mode:
            print(json.dumps(result, ensure_ascii=True))
        else:
            show_warnings(result["warnings"], sys.stdout)
            if result["dryRun"]:
                for share in result["shares"]:
                    print(scrub(f"{share['virtualName']}: {share['physicalFolderCount']} Drive folders ({share['visibility']})"))
                print(f"Preview: {result['shareCount']} shares backed by {result['physicalFolderCount']} Drive folders. No access changed; no file written.")
            else:
                print(scrub(f"Exported {result['shareCount']} shares backed by {result['physicalFolderCount']} Drive folders to {result['output']}."))
        return 0
    except (ExportError, OSError, ValueError, TypeError, KeyError, UnicodeError, KeyboardInterrupt) as error:
        failure = error if isinstance(error, ExportError) else ExportError("RUNTIME_ERROR", "Export interrupted." if isinstance(error, KeyboardInterrupt) else str(error))
        envelope = {"ok": False, "error": {"code": failure.code, "message": str(failure),
            "exitCode": failure.exit_code, "details": failure.details, "hint": failure.hint}}
        if json_mode:
            print(json.dumps(envelope, ensure_ascii=True), file=sys.stderr)
        else:
            print(str(failure), file=sys.stderr)
            if failure.hint:
                print(failure.hint, file=sys.stderr)
        return failure.exit_code


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
