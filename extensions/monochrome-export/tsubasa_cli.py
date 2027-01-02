import errno
import json
import os
import re
import subprocess
import tempfile


EMAIL_RE = re.compile(r"[\w.!#$%&'*+/=?^`{|}~-]+@[\w.*-]+")
DRIVE_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,256}")
STDERR_EXCERPT_LIMIT = 512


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
        raise ExportError("CLI_UNAVAILABLE", "Run this extension through tsubasa ext monochrome-export.")
    return command


def _close_quietly(stream):
    if stream is None:
        return
    try:
        stream.close()
    except OSError:
        pass


def _append_excerpt(excerpt, line):
    cleaned = scrub(line)
    if not cleaned:
        return excerpt
    combined = f"{excerpt}\n{cleaned}" if excerpt else cleaned
    if len(combined) > STDERR_EXCERPT_LIMIT:
        return combined[-STDERR_EXCERPT_LIMIT:]
    return combined


def _callback_error(stderr, returncode):
    hint = None
    details = None
    try:
        envelope = json.loads(stderr)
        error = envelope["error"]
        code = error["code"]
        message = error["message"]
        if not isinstance(code, str) or not isinstance(message, str):
            raise ValueError()
        hint = error.get("hint")
        details = error.get("details")
    except (ValueError, KeyError, TypeError):
        code = "CLI_FAILED"
        message = stderr.strip() or "Tsubasa CLI callback failed."
    exit_code = returncode if returncode in range(1, 7) else 1
    return ExportError(code, message, exit_code, hint=hint, details=details)


def load_target_files(command, kind, selector, path):
    args = ["--json"]
    if kind == "pool":
        args += ["--pool", selector, "export", "--path", path, "--include", "pools,folders,files"]
    else:
        args += ["export", "--account", selector, "--path", path, "--include", "accounts,files"]
    args += ["--trashed", "exclude", "--format", "jsonl"]

    meta = None
    pools = []
    accounts = []
    folders = []
    files = []
    with tempfile.TemporaryFile() as stderr:
        process = subprocess.Popen(
            command + args,
            shell=False,
            stdout=subprocess.PIPE,
            stderr=stderr,
            text=True,
            encoding="utf-8",
        )
        try:
            for line in process.stdout:
                try:
                    record = json.loads(line)
                except ValueError as error:
                    raise ExportError("INVALID_CATALOG", "Tsubasa returned invalid JSONL.") from error
                if not isinstance(record, dict):
                    raise ExportError("INVALID_CATALOG", "Tsubasa returned an invalid catalog record.")
                record_type = record.get("_type")
                if meta is None:
                    if record_type != "meta" or type(record.get("schemaVersion")) is not int or record["schemaVersion"] != 1:
                        raise ExportError("UNSUPPORTED_SCHEMA", "Expected Tsubasa catalog schema version 1.")
                    meta = record
                elif record_type == "pools":
                    pools.append(record)
                elif record_type == "accounts":
                    accounts.append(record)
                elif record_type == "folders":
                    folders.append(record)
                elif record_type == "files":
                    files.append(record)
                else:
                    raise ExportError("INVALID_CATALOG", "Tsubasa returned an unexpected catalog record.")
            returncode = process.wait()
            if returncode:
                stderr.seek(0)
                raise _callback_error(stderr.read().decode("utf-8", errors="replace"), returncode)
            if meta is None:
                raise ExportError("INVALID_CATALOG", "Tsubasa returned an empty catalog stream.")
        finally:
            _close_quietly(process.stdout)
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()

    exported_at = meta.get("exportedAt")
    if type(exported_at) not in (int, float) or isinstance(exported_at, bool):
        raise ExportError("INVALID_CATALOG", "Catalog generation timestamp is missing.")

    if kind == "pool":
        if len(pools) != 1 or type(pools[0].get("id")) is not int or pools[0]["id"] <= 0:
            raise ExportError("INVALID_CATALOG", "Tsubasa returned an invalid pool record.")
        pool_id = pools[0]["id"]
    else:
        if len(accounts) != 1 or type(accounts[0].get("poolId")) is not int or accounts[0]["poolId"] <= 0:
            raise ExportError("INVALID_CATALOG", "Tsubasa returned an invalid account record.")
        pool_id = accounts[0]["poolId"]
        folders = []
    return exported_at, pool_id, folders, files


def grant_editor(command, request, dry_run, on_progress=None):
    args = command + ["share", "grant-editor", "--stdin", "--json", "--dry-run" if dry_run else "--yes"]
    payload = json.dumps(request)
    last_error = None
    excerpt = ""

    with tempfile.TemporaryFile(mode="w+", encoding="utf-8") as stdout_file:
        process = subprocess.Popen(
            args,
            stdin=subprocess.PIPE,
            stdout=stdout_file,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            shell=False,
        )
        try:
            try:
                if process.stdin is not None:
                    process.stdin.write(payload)
                    process.stdin.close()
            except BrokenPipeError:
                _close_quietly(process.stdin)
            except OSError as error:
                if error.errno not in {errno.EINVAL, errno.EPIPE}:
                    raise
                _close_quietly(process.stdin)

            if process.stderr is not None:
                for line in process.stderr:
                    stripped = line.strip()
                    if not stripped:
                        continue
                    try:
                        record = json.loads(stripped)
                    except ValueError:
                        excerpt = _append_excerpt(excerpt, stripped)
                        continue
                    if not isinstance(record, dict):
                        excerpt = _append_excerpt(excerpt, stripped)
                        continue
                    if record.get("event") == "folder_editor_progress":
                        if on_progress is not None:
                            on_progress(record)
                        continue
                    if record.get("ok") is False and isinstance(record.get("error"), dict):
                        error = record["error"]
                        if isinstance(error.get("code"), str) and isinstance(error.get("message"), str):
                            last_error = error
                        else:
                            last_error = None
                            excerpt = _append_excerpt(excerpt, stripped)
                        continue
                    excerpt = _append_excerpt(excerpt, stripped)

            returncode = process.wait()
        finally:
            _close_quietly(process.stdin)
            _close_quietly(process.stderr)
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()

        if returncode:
            exit_code = returncode if returncode in range(1, 7) else 1
            if last_error is None:
                details = {"stderr": excerpt} if excerpt else None
                raise ExportError("CLI_FAILED", "Tsubasa CLI callback failed without a valid error response.",
                    exit_code, details=details)
            raise ExportError(last_error["code"], last_error["message"], exit_code,
                hint=last_error.get("hint"), details=last_error.get("details"))

        stdout_file.seek(0)
        try:
            return json.load(stdout_file)
        except ValueError as error:
            raise ExportError("INVALID_RESPONSE", "Tsubasa returned invalid JSON.") from error


def validate_grant_response(payload, target_count, dry_run, preview=None):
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
        if not isinstance(ids, list) or not ids or any(
            not isinstance(fid, str) or fid == "root" or not DRIVE_ID_RE.fullmatch(fid) for fid in ids
        ):
            invalid()
        mappings[index] = sorted(set(ids))
    all_ids = [fid for ids in mappings.values() for fid in ids]
    if len(set(all_ids)) != len(all_ids):
        raise ExportError("OVERLAPPING_TARGETS", "A Drive folder occurs in more than one selected source.", 4)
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
    if not isinstance(warnings, list) or any(
        not isinstance(w, str) or not re.fullmatch(r"[A-Z][A-Z0-9_]*", w) for w in warnings
    ):
        invalid()
    if preview is not None and (key != preview["planKey"] or mappings != preview["mappings"]):
        invalid()
    return {
        "planKey": key,
        "mappings": mappings,
        "warnings": sorted(set(warnings)),
        "physicalFolderCount": len(all_ids),
    }
