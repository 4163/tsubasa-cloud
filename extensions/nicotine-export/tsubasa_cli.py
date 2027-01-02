import json
import os
import re
import subprocess


EMAIL_RE = re.compile(r"[\w.!#$%&'*+/=?^`{|}~-]+@[\w.*-]+")
DRIVE_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,256}")


def scrub(value):
    if isinstance(value, str):
        return EMAIL_RE.sub("[redacted email]", value)
    if isinstance(value, list):
        return [scrub(item) for item in value]
    if isinstance(value, dict):
        return {key: scrub(item) for key, item in value.items()}
    return value


class ExportError(Exception):
    def __init__(self, code, message, exit_code=1, hint=None, details=None):
        super().__init__(scrub(message))
        self.code = code
        self.exit_code = exit_code
        self.hint = scrub(hint)
        self.details = scrub(details)


def cli_command():
    try:
        command = json.loads(os.environ.get("TSUBASA_CLI_COMMAND_JSON", "null"))
    except ValueError as error:
        raise ExportError("CLI_UNAVAILABLE", "Invalid TSUBASA_CLI_COMMAND_JSON.") from error
    if not isinstance(command, list) or not command or any(not isinstance(v, str) or not v for v in command):
        raise ExportError("CLI_UNAVAILABLE", "Run this extension through tsubasa ext nicotine-export.")
    return command


def grant_viewer(command, request, dry_run):
    result = subprocess.run(command + ["share", "grant-viewer", "--stdin", "--json",
        "--dry-run" if dry_run else "--yes"], input=json.dumps(request),
        shell=False, capture_output=True, encoding="utf-8")
    if result.returncode:
        try:
            error = json.loads(result.stderr)["error"]
            if not isinstance(error, dict) or not isinstance(error.get("message"), str) or not isinstance(error.get("code"), str):
                raise ValueError()
        except (ValueError, KeyError, TypeError):
            raise ExportError("CLI_FAILED", "Tsubasa CLI callback failed without a valid error response.",
                result.returncode if result.returncode in range(1, 7) else 1) from None
        raise ExportError(error["code"], error["message"],
            result.returncode if result.returncode in range(1, 7) else 1,
            hint=error.get("hint"), details=error.get("details"))
    try:
        return json.loads(result.stdout)
    except ValueError as error:
        raise ExportError("INVALID_RESPONSE", "Tsubasa returned invalid JSON.") from error


def validate_response(payload, target_count, dry_run, preview=None):
    def invalid():
        raise ExportError("INVALID_RESPONSE", "Tsubasa returned an invalid or changed folder-sharing plan.")

    if not isinstance(payload, dict) or type(payload.get("dryRun")) is not bool or payload["dryRun"] != dry_run:
        invalid()
    key = payload.get("planKey")
    if not isinstance(key, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", key):
        invalid()
    targets = payload.get("targets")
    if not isinstance(targets, list) or len(targets) != target_count:
        invalid()
    mappings = {}
    for target in targets:
        if not isinstance(target, dict):
            invalid()
        index, ids = target.get("index"), target.get("folderIds")
        if type(index) is not int or index not in range(target_count) or index in mappings:
            invalid()
        if not isinstance(ids, list) or not ids or any(not isinstance(fid, str) or not DRIVE_ID_RE.fullmatch(fid) for fid in ids):
            invalid()
        mappings[index] = sorted(set(ids))
    all_ids = [fid for ids in mappings.values() for fid in ids]
    if len(set(all_ids)) != len(all_ids):
        raise ExportError("FOLDER_OVERLAP", "A Drive folder occurs in more than one selected share.", 4)
    permissions = payload.get("permissions")
    if not isinstance(permissions, list):
        invalid()
    statuses = {"would_grant", "existing"} if dry_run else {"existing", "granted", "reconciled"}
    seen = set()
    for permission in permissions:
        if not isinstance(permission, dict):
            invalid()
        fid = permission.get("folderId")
        if not isinstance(fid, str) or fid not in all_ids or fid in seen or permission.get("status") not in statuses:
            invalid()
        seen.add(fid)
    if seen != set(all_ids):
        invalid()
    warnings = payload.get("warnings")
    if not isinstance(warnings, list) or any(not isinstance(w, str) or not re.fullmatch(r"[A-Z][A-Z0-9_]*", w) for w in warnings):
        invalid()
    if preview is not None and (key != preview["planKey"] or mappings != preview["mappings"]):
        invalid()
    return {"planKey": key, "mappings": mappings, "warnings": sorted(set(warnings)),
        "physicalFolderCount": len(all_ids)}
