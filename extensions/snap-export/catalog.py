import json
import os
import re
import subprocess
import tempfile


class ExportError(Exception):
    def __init__(self, code, message, exit_code=1, hint=None):
        super().__init__(message)
        self.code = code
        self.exit_code = exit_code
        self.hint = redact_message(hint) if isinstance(hint, str) else None


def redact_message(message):
    return re.sub(r"[\w.!#$%&'*+/=?^`{|}~-]+@[\w.*-]+",
                  lambda match: match[0] if "***" in match[0] else "[redacted email]", str(message))


def cli_command():
    raw = os.environ.get("TSUBASA_CLI_COMMAND_JSON")
    if raw is None:
        entry = os.environ.get("TSUBASA_CLI_BIN")
        if not entry:
            raise ExportError("CLI_UNAVAILABLE", "Run this tool through tsubasa ext snap-export.")
        return ["node", entry]
    try:
        command = json.loads(raw)
    except ValueError as error:
        raise ExportError("CLI_UNAVAILABLE", "Invalid TSUBASA_CLI_COMMAND_JSON.") from error
    if not isinstance(command, list) or not command or not all(isinstance(v, str) and v for v in command):
        raise ExportError("CLI_UNAVAILABLE", "TSUBASA_CLI_COMMAND_JSON must be a nonempty string array.")
    return command


def callback_error(stderr, returncode):
    hint = None
    try:
        envelope = json.loads(stderr)
        error = envelope["error"]
        code = error["code"]
        message = error["message"]
        if not isinstance(code, str) or not isinstance(message, str):
            raise ValueError()
        hint = error.get("hint")
    except (ValueError, KeyError, TypeError):
        code = "CLI_FAILED"
        message = stderr.strip() or "Tsubasa CLI callback failed."
    return ExportError(code, redact_message(message), returncode if returncode in (1, 2, 3, 4, 5, 6) else 1, hint)


def run_json(command, args):
    result = subprocess.run(command + ["--json"] + args, shell=False, capture_output=True, encoding="utf-8")
    if result.returncode:
        raise callback_error(result.stderr, result.returncode)
    try:
        payload = json.loads(result.stdout)
    except ValueError as error:
        raise ExportError("INVALID_CATALOG", "Tsubasa returned invalid JSON.") from error
    if not isinstance(payload, dict):
        raise ExportError("INVALID_CATALOG", "Tsubasa returned an invalid response.")
    return payload


def resolve_target(command, target, pool):
    args = (["--pool", pool] if pool else []) + ["stat", target]
    result = run_json(command, args)
    if result.get("kind") != "folder":
        raise ExportError("VALIDATION_ERROR", "The export target must be a directory.", 2)
    try:
        pool_id = result["poolId"]
        slug = result["poolSlug"]
        path = result["item"]["virtualPath"]
        if type(pool_id) is not int or not isinstance(slug, str) or not isinstance(path, str) or not path.startswith("/"):
            raise ValueError()
    except (KeyError, TypeError, ValueError) as error:
        raise ExportError("INVALID_CATALOG", "Tsubasa returned an invalid directory.") from error
    return pool_id, slug, path


def resolve_accounts(command, selectors, pool_id):
    refs = []
    for selector in selectors:
        result = run_json(command, ["--pool", str(pool_id), "export", "--account", selector,
                                    "--entity", "accounts", "--fields", "accountRef,poolId", "--format", "json"])
        rows = result.get("accounts")
        if not isinstance(rows, list):
            raise ExportError("INVALID_CATALOG", "Tsubasa returned invalid account records.")
        if not rows:
            raise ExportError("VALIDATION_ERROR", "The selected account belongs to another pool.", 2)
        if len(rows) != 1 or not isinstance(rows[0], dict) or rows[0].get("poolId") != pool_id:
            raise ExportError("INVALID_CATALOG", "Tsubasa returned an invalid account selection.")
        ref = rows[0].get("accountRef")
        if not isinstance(ref, str) or not re.fullmatch(r"acc_[0-9a-f]{8}", ref):
            raise ExportError("INVALID_CATALOG", "Tsubasa returned an invalid account reference.")
        if ref not in refs:
            refs.append(ref)
    return refs


def load_catalog(command, pool_id, path):
    args = ["--json", "--pool", str(pool_id), "export", "--path", path, "--include",
            "pools,accounts,folders,files", "--trashed", "exclude", "--format", "jsonl"]
    records = {"pools": [], "accounts": [], "folders": [], "files": []}
    meta = None
    with tempfile.TemporaryFile() as stderr:
        process = subprocess.Popen(command + args, shell=False, stdout=subprocess.PIPE, stderr=stderr,
                                   text=True, encoding="utf-8")
        try:
            for line in process.stdout:
                try:
                    record = json.loads(line)
                except ValueError as error:
                    raise ExportError("INVALID_CATALOG", "Tsubasa returned invalid JSONL.") from error
                if not isinstance(record, dict):
                    raise ExportError("INVALID_CATALOG", "Tsubasa returned an invalid catalog record.")
                kind = record.get("_type")
                if meta is None:
                    if kind != "meta" or type(record.get("schemaVersion")) is not int or record["schemaVersion"] != 1:
                        raise ExportError("UNSUPPORTED_SCHEMA", "Expected Tsubasa catalog schema version 1.")
                    meta = record
                elif kind in records:
                    records[kind].append(record)
                else:
                    raise ExportError("INVALID_CATALOG", "Tsubasa returned an unexpected catalog record.")
            returncode = process.wait()
            if returncode:
                stderr.seek(0)
                raise callback_error(stderr.read().decode("utf-8", errors="replace"), returncode)
            if meta is None:
                raise ExportError("INVALID_CATALOG", "Tsubasa returned an empty catalog stream.")
        finally:
            process.stdout.close()
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
    records["meta"] = meta
    return records
