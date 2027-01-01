import os
from pathlib import Path
import tempfile
import zipfile

from catalog import ExportError


def validate_destination(output, force):
    destination = Path(os.path.abspath(output))
    if destination.suffix.lower() != ".zip" or not destination.parent.is_dir() or destination.is_dir():
        raise ExportError("VALIDATION_ERROR", "Output must be a .zip file in an existing directory.", 2)
    if os.path.lexists(destination) and not force:
        raise ExportError("OUTPUT_EXISTS", f"Output already exists: {destination}. Use --force to replace it.", 4)
    return destination


def write_archive(output, entries, force=False):
    destination = validate_destination(output, force)
    descriptor, temporary = tempfile.mkstemp(prefix=".snap-export-", suffix=".zip", dir=destination.parent)
    os.close(descriptor)
    try:
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            for name, content in entries.items():
                archive.writestr(name, content.encode("utf-8") if isinstance(content, str) else content)
        validate_destination(destination, force)
        os.replace(temporary, destination)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    return destination
