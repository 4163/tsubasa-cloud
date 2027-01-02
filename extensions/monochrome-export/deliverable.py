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


def _relative_parts(row, root_path, pool_id):
    virtual_path = row.get("virtualPath")
    if row.get("poolId") != pool_id or not isinstance(virtual_path, str):
        raise ExportError("INVALID_CATALOG", "Invalid pool or path in catalog record.")
    if virtual_path == root_path:
        return ()
    prefix = root_path.rstrip("/") + "/"
    if not virtual_path.startswith(prefix):
        raise ExportError("INVALID_CATALOG", "Catalog record falls outside the selected directory.")
    parts = tuple(virtual_path[len(prefix):].split("/"))
    if any(not part or part in (".", "..") or "\\" in part for part in parts):
        raise ExportError("INVALID_CATALOG", "Invalid catalog path components.")
    return parts


def build_source_tree(root_path, pool_id, folder_rows, file_rows, include_empty_folders):
    nodes = {(): {"files": [], "children": []}}

    def ensure(parts):
        for depth in range(1, len(parts) + 1):
            current = parts[:depth]
            if current not in nodes:
                nodes[current] = {"files": [], "children": []}
                nodes[current[:-1]]["children"].append(current)

    if include_empty_folders:
        for row in folder_rows:
            parts = _relative_parts(row, root_path, pool_id)
            ensure(parts)

    seen_files = set()
    file_count = 0
    total_bytes = 0

    for row in file_rows:
        parts = _relative_parts(row, root_path, pool_id)
        if not parts or parts in seen_files or row.get("isTrashed") is not False:
            raise ExportError("INVALID_CATALOG", "Invalid or duplicate file in active catalog.")
        seen_files.add(parts)

        drive_file_id = row.get("driveFileId")
        if not isinstance(drive_file_id, str) or not DRIVE_ID_RE.fullmatch(drive_file_id):
            raise ExportError("INVALID_CATALOG", "Invalid Google Drive file ID in catalog record.")
        name = row.get("name")
        if name != parts[-1]:
            raise ExportError("INVALID_CATALOG", "Catalog file name does not match its path.")
        size_bytes = row.get("sizeBytes")
        if type(size_bytes) is not int or size_bytes < 0:
            raise ExportError("INVALID_CATALOG", "Invalid file size in catalog record.")
        mime_type = row.get("mimeType")
        if mime_type is not None and not isinstance(mime_type, str):
            raise ExportError("INVALID_CATALOG", "Invalid MIME type in catalog record.")
        updated_at = row.get("updatedAt")
        if updated_at is not None and type(updated_at) is not int:
            raise ExportError("INVALID_CATALOG", "Invalid updatedAt timestamp in catalog record.")

        ensure(parts[:-1])
        nodes[parts[:-1]]["files"].append({
            "id": drive_file_id,
            "name": name,
            "sizeBytes": size_bytes,
            "mimeType": mime_type,
            "updatedAtMs": updated_at,
        })
        file_count += 1
        total_bytes += size_bytes

    for node in nodes.values():
        node["children"].sort()
        node["files"].sort(key=lambda item: item["name"])

    raw_directories = {}
    raw_directory_ids = {}
    pending = [((), "", 0)]
    while pending:
        parts, parent_id, depth = pending.pop()
        node = nodes[parts]
        children = []
        for index, child in enumerate(node["children"], 1):
            child_id = f"{parent_id}{chr(ord('a') + depth)}{index}"
            children.append((child, child_id, depth + 1))
        if node["files"]:
            rel_dir = "/".join(parts)
            raw_directory_ids[rel_dir] = parent_id
            raw_directories[rel_dir] = [
                {
                    "id": item["id"],
                    "name": item["name"],
                    "sizeBytes": item["sizeBytes"],
                    "mimeType": item["mimeType"],
                    "updatedAtMs": item["updatedAtMs"],
                    "itemId": item_id,
                }
                for item_id, item in enumerate(node["files"], 1)
            ]
        pending.extend(reversed(children))

    directories = {}
    directory_ids = {}
    for rel_dir in sorted(raw_directories):
        directories[rel_dir] = raw_directories[rel_dir]
        directory_ids[rel_dir] = raw_directory_ids[rel_dir]
    return directories, directory_ids, file_count, total_bytes


def manifest_bytes(email, exported_at_ms, targets, mappings, directories_by_index, directory_ids_by_index):
    sources = [
        {
            "id": target["name"],
            "rootPath": target["path"],
            "role": "writer",
            "folderIds": mappings[index],
            "directoryIds": directory_ids_by_index[index],
            "directories": directories_by_index[index],
        }
        for index, target in enumerate(targets)
    ]
    sources.sort(key=lambda source: (source["id"].casefold(), source["id"]))
    manifest = {
        "format": "miss-monochrome-archive",
        "version": 2,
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
