from datetime import datetime, timezone
import errno
import json
import os
from pathlib import Path
import tempfile

from tsubasa_cli import DRIVE_ID_RE, ExportError


def validate_destination(output, force):
    destination = Path(os.path.abspath(output))
    if (destination.suffix.lower() != ".json" or not destination.parent.is_dir()
            or destination.is_dir() or destination.is_symlink()):
        raise ExportError(
            "VALIDATION_ERROR",
            "Output must be a .json file in an existing directory, not a directory or symlink.",
            2,
        )
    if os.path.lexists(destination) and not force:
        raise ExportError("OUTPUT_EXISTS", "Output already exists. Use --force to replace it.", 4)
    return destination


def format_iso_utc(epoch_ms):
    dt = datetime.fromtimestamp(epoch_ms / 1000.0, tz=timezone.utc)
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _relative_dir_and_name(virtual_path, root_path):
    if not isinstance(virtual_path, str) or not virtual_path.startswith("/") or "\\" in virtual_path:
        raise ExportError("INVALID_CATALOG", "Invalid file path in catalog record.")
    prefix = root_path.rstrip("/") + "/"
    if not virtual_path.startswith(prefix):
        raise ExportError("INVALID_CATALOG", "Catalog file falls outside the selected directory.")
    rel = virtual_path[len(prefix):]
    if not rel:
        raise ExportError("INVALID_CATALOG", "Invalid file path in catalog record.")
    parts = rel.split("/")
    if any(not part or part in (".", "..") for part in parts):
        raise ExportError("INVALID_CATALOG", "Invalid catalog path components.")
    return "/".join(parts[:-1]), parts[-1]


def build_source_directories(root_path, pool_id, file_rows):
    grouped = {}
    seen_paths = set()
    file_count = 0
    total_bytes = 0

    for row in file_rows:
        if row.get("poolId") != pool_id or row.get("isTrashed") is not False:
            raise ExportError("INVALID_CATALOG", "Invalid or trashed file in active catalog.")
        virtual_path = row.get("virtualPath")
        rel_dir, file_name = _relative_dir_and_name(virtual_path, root_path)
        if virtual_path in seen_paths:
            raise ExportError("INVALID_CATALOG", "Duplicate file path in active catalog.")
        seen_paths.add(virtual_path)

        drive_file_id = row.get("driveFileId")
        if not isinstance(drive_file_id, str) or not DRIVE_ID_RE.fullmatch(drive_file_id):
            raise ExportError("INVALID_CATALOG", "Invalid Google Drive file ID in catalog record.")
        name = row.get("name")
        if name != file_name:
            raise ExportError("INVALID_CATALOG", "Catalog file name does not match its path.")
        size_bytes = row.get("sizeBytes")
        if type(size_bytes) is not int or size_bytes < 0:
            raise ExportError("INVALID_CATALOG", "Invalid file size in catalog record.")
        mime_type = row.get("mimeType")
        if mime_type is not None and not isinstance(mime_type, str):
            raise ExportError("INVALID_CATALOG", "Invalid MIME type in catalog record.")
        updated_at = row.get("updatedAt")
        if updated_at is not None and (type(updated_at) is not int):
            raise ExportError("INVALID_CATALOG", "Invalid updatedAt timestamp in catalog record.")

        grouped.setdefault(rel_dir, []).append({
            "id": drive_file_id,
            "name": name,
            "sizeBytes": size_bytes,
            "mimeType": mime_type,
            "updatedAtMs": updated_at,
        })
        file_count += 1
        total_bytes += size_bytes

    directories = {}
    for rel_dir in sorted(grouped):
        entries = grouped[rel_dir]
        entries.sort(key=lambda item: (item["name"], item["id"]))
        directories[rel_dir] = entries
    return directories, file_count, total_bytes


def manifest_bytes(email, exported_at_ms, targets, mappings, directories_by_index):
    sources = [
        {
            "id": target["name"],
            "rootPath": target["path"],
            "role": "writer",
            "folderIds": mappings[index],
            "directories": directories_by_index[index],
        }
        for index, target in enumerate(targets)
    ]
    sources.sort(key=lambda source: (source["id"].casefold(), source["id"]))
    manifest = {
        "format": "miss-monochrome-archive",
        "version": 1,
        "exportedAt": format_iso_utc(exported_at_ms),
        "serviceAccountEmail": email,
        "sources": sources,
    }
    return json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def stage_manifest(destination, content, force):
    descriptor, name = tempfile.mkstemp(prefix=".monochrome-drive-archive-", suffix=".json", dir=destination.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        if not force and os.name != "nt":
            probe = str(temporary) + ".probe"
            os.link(temporary, probe)
            os.unlink(probe)
        return temporary
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise


def publish_manifest(temporary, destination, force):
    try:
        validate_destination(destination, force)
        if force:
            os.replace(temporary, destination)
        else:
            try:
                os.link(temporary, destination)
            except OSError as error:
                if os.name != "nt" or error.errno not in {errno.EPERM, errno.EACCES, errno.ENOSYS, errno.ENOTSUP, errno.EXDEV}:
                    raise
                os.rename(temporary, destination)
            else:
                temporary.unlink()
    except (OSError, ExportError) as error:
        raise ExportError(
            "OUTPUT_PUBLISH_FAILED",
            "Editor access was granted, but the output could not be published. "
            f"The prepared manifest is at {temporary}.",
            hint="Keep the prepared file and move it to the intended output path.",
            details={"recoveryPath": str(temporary), "editorAccessGranted": True},
        ) from error
