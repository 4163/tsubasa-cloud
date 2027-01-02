import argparse
from datetime import datetime
import json
import re
import sys

from archive import validate_destination, write_archive
from catalog import ExportError, cli_command, load_catalog, redact_message, resolve_accounts, resolve_target
from render import VARIANTS, render_entries
from tree import build_tree


class ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise ExportError("USAGE_ERROR", message, 2)


def parse_args(argv):
    parser = ArgumentParser(prog="tsubasa ext snap-export", description="Export a pool or directory as snap data and HTML outputs in a ZIP.",
        epilog='''Examples:
  tsubasa ext snap-export --pool "Media Archive"
  tsubasa ext snap-export archive:/Pictures/Photobooks --variant single-file_dom
  tsubasa ext snap-export archive:/Pictures --include-account acc_1234abcd -o pictures.zip''',
        formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("target", nargs="?", default="/", help="Directory path or pool:/path; default /")
    parser.add_argument("--pool", help="Pool ID, slug, or name; overrides inherited pool")
    parser.add_argument("-o", "--output", help="ZIP destination; default snap-<pool>[-<path>].zip")
    parser.add_argument("--variant", choices=("all",) + VARIANTS, default="all", help="Page variant; default all")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--include-account", action="append", default=[], help="Include an account reference, ID, email, or unique email prefix; repeat to add")
    group.add_argument("--exclude-account", action="append", default=[], help="Exclude an account selector; repeat to add")
    parser.add_argument("--title", help="Public page heading; default pool name and selected path")
    parser.add_argument("--force", action="store_true", help="Replace an existing ZIP")
    parser.add_argument("--json", action="store_true", help="Print one JSON result")
    args = parser.parse_args(argv)
    for name in ("target", "pool", "output", "title"):
        value = getattr(args, name)
        if value is not None and not value.strip():
            raise ExportError("VALIDATION_ERROR", f"{name} must not be blank.", 2)
    if any(not value.strip() for value in args.include_account + args.exclude_account):
        raise ExportError("VALIDATION_ERROR", "Account selectors must not be blank.", 2)
    return args


def default_output(slug, path):
    pool_slug = re.sub(r"[^a-z0-9-]", "-", slug.lower()).strip("-")[:48] or "pool"
    path_slug = re.sub(r"[^a-z0-9]+", "-", path.lower()).strip("-")[:96].rstrip("-") or "directory"
    return f"snap-{pool_slug}{'-' + path_slug if path != '/' else ''}.zip"


def export_snapshot(args):
    if args.output:
        validate_destination(args.output, args.force)
    command = cli_command()
    pool_id, slug, path = resolve_target(command, args.target, args.pool)
    output = args.output or default_output(slug, path)
    validate_destination(output, args.force)
    includes = resolve_accounts(command, args.include_account, pool_id)
    excludes = resolve_accounts(command, args.exclude_account, pool_id)
    catalog = load_catalog(command, pool_id, path)
    pools = [pool for pool in catalog["pools"] if pool.get("id") == pool_id]
    if len(pools) != 1 or not isinstance(pools[0].get("name"), str):
        raise ExportError("INVALID_CATALOG", "Catalog does not contain the selected pool.")
    available_refs = {account.get("accountRef") for account in catalog["accounts"] if account.get("poolId") == pool_id}
    if any(ref not in available_refs for ref in includes + excludes):
        raise ExportError("ACCOUNT_NOT_FOUND", "A selected account disappeared from the catalog.", 6)
    title = args.title if args.title is not None else pools[0]["name"] + (path if path != "/" else "")
    generated_at = catalog["meta"].get("exportedAt")
    if type(generated_at) not in (int, float):
        raise ExportError("INVALID_CATALOG", "Catalog generation timestamp is missing.")
    version = datetime.fromtimestamp(generated_at / 1000).strftime("%y%m%d.%H%M")
    data, file_count, folder_count, total_bytes, warnings = build_tree(catalog, pool_id, path, includes, excludes, version)
    variants = list(VARIANTS) if args.variant == "all" else [args.variant]
    entries = render_entries(data, title, file_count, folder_count, total_bytes, generated_at, variants)
    destination = write_archive(output, entries, args.force)
    for warning in warnings:
        print(f"Warning: {warning['accountRef']} matched no files in this directory.", file=sys.stderr)
    return {"ok": True, "output": str(destination), "variants": variants, "fileCount": file_count,
            "folderCount": folder_count, "totalBytes": total_bytes, "warnings": warnings}


def main():
    json_mode = "--json" in sys.argv[1:]
    try:
        result = export_snapshot(parse_args(sys.argv[1:]))
        if json_mode:
            print(json.dumps(result, ensure_ascii=True, separators=(",", ":")))
        else:
            print(f"Exported {result['fileCount']} files in {result['folderCount']} folders to {result['output']}")
        return 0
    except (ExportError, OSError, ValueError, TypeError, KeyError, OverflowError) as error:
        failure = error if isinstance(error, ExportError) else ExportError("RUNTIME_ERROR", str(error))
        message = redact_message(failure)
        if json_mode:
            print(json.dumps({"ok": False, "error": {"code": failure.code, "message": message,
                "exitCode": failure.exit_code, "details": None, "hint": failure.hint}}, ensure_ascii=True), file=sys.stderr)
        else:
            print(message, file=sys.stderr)
            if failure.hint:
                print(failure.hint, file=sys.stderr)
        return failure.exit_code


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
