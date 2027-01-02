import errno
import json
import os
from pathlib import Path
import tempfile

from tsubasa_cli import ExportError


def validate_destination(output, force):
    destination = Path(os.path.abspath(output))
    if destination.suffix.lower() != ".json" or not destination.parent.is_dir() or destination.is_dir() or destination.is_symlink():
        raise ExportError("VALIDATION_ERROR", "Output must be a .json file in an existing directory, not a directory or symlink.", 2)
    if os.path.lexists(destination) and not force:
        raise ExportError("OUTPUT_EXISTS", "Output already exists. Use --force to replace it.", 4)
    return destination


def manifest_bytes(email, targets, mappings, visibility):
    shares = [{"virtualName": target["name"], "visibility": visibility, "folderIds": mappings[index]}
        for index, target in enumerate(targets)]
    shares.sort(key=lambda share: (share["virtualName"].casefold(), share["virtualName"]))
    manifest = {"format": "nicotine-cloud-google-drive-shares", "version": 1,
        "serviceAccountEmail": email, "shares": shares}
    encoded = (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    if len(encoded) > 5 * 1024 * 1024:
        raise ExportError("VALIDATION_ERROR", "The manifest exceeds Nicotine's 5 MiB import limit.", 2)
    return encoded


def stage_manifest(destination, content, force):
    descriptor, name = tempfile.mkstemp(prefix=".nicotine-drive-shares-", suffix=".json", dir=destination.parent)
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
                # Windows rename fails when the destination exists, unlike POSIX rename.
                if os.name != "nt" or error.errno not in {errno.EPERM, errno.EACCES, errno.ENOSYS, errno.ENOTSUP, errno.EXDEV}:
                    raise
                os.rename(temporary, destination)
            else:
                temporary.unlink()
    except (OSError, ExportError) as error:
        raise ExportError("OUTPUT_PUBLISH_FAILED",
            "Viewer access was granted, but the output could not be published. "
            f"The prepared manifest is at {temporary}.",
            hint="Keep the prepared file and move it to the intended output path.",
            details={"recoveryPath": str(temporary), "viewerAccessGranted": True}) from error
