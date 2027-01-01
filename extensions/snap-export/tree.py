from datetime import datetime
import re

from catalog import ExportError


ICON_PRESETS = {
    "default": "accurip ass bin cfg cue m3u iso mds xspf ani cur eot inf moc sample scr skel ttf woff woff2",
    "video": "avi f4v flv m4v mkv mov mp4 mpg rmvb ts vob webm wmv m2ts",
    "image": "bmp gif jfif jpeg jpg png ico webp svg",
    "text": "log nfo txt csv",
    "text-html": "html mhtml css json py",
    "application-pdf": "pdf",
    "application-javascript": "js",
    "application-x-7z-compressed": "7z zip rar",
    "application-x-shockwave-flash": "swf",
    "bat": "bat", "docx": "docx", "xlsx": "xlsx", "db": "db", "exe": "exe", "ini": "ini",
    "lossy": "m4a mp3 opus wma", "lossless": "flac", "lossless-alt": "wav ape ogg wv",
}
EXTENSION_PRESETS = {ext: preset for preset, extensions in ICON_PRESETS.items() for ext in extensions.split()}


def format_size(size):
    if not size:
        return "N/A"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if size < 1024:
            return f"{size:.2f} {unit}"
        size /= 1024
    return f"{size:.2f} PB"


def format_date(timestamp):
    if not timestamp:
        return "N/A"
    try:
        return datetime.fromtimestamp(timestamp).strftime("%d/%m/%Y %I:%M %p")
    except (OverflowError, OSError, ValueError):
        return "N/A"


def relative_parts(row, root, pool_id):
    virtual_path = row.get("virtualPath")
    if row.get("poolId") != pool_id or not isinstance(virtual_path, str):
        raise ExportError("INVALID_CATALOG", "Invalid pool or path in catalog record.")
    if virtual_path == root:
        return ()
    prefix = root.rstrip("/") + "/"
    if not virtual_path.startswith(prefix):
        raise ExportError("INVALID_CATALOG", "Catalog record falls outside the selected directory.")
    parts = tuple(virtual_path[len(prefix):].split("/"))
    if any(not part or part in (".", "..") or "\\" in part for part in parts):
        raise ExportError("INVALID_CATALOG", "Invalid catalog path components.")
    return parts


def build_tree(catalog, pool_id, root, include_refs, exclude_refs, version):
    nodes = {(): {"files": [], "children": [], "size": 0, "date": None}}
    filtered = bool(include_refs or exclude_refs)
    includes, excludes = set(include_refs), set(exclude_refs)
    matches = {ref: 0 for ref in include_refs}
    baseline_count = 0

    def ensure(parts):
        for depth in range(1, len(parts) + 1):
            current = parts[:depth]
            if current not in nodes:
                nodes[current] = {"files": [], "children": [], "size": 0, "date": None}
                nodes[current[:-1]]["children"].append(current)

    folder_dates = {}
    for row in catalog["folders"]:
        parts = relative_parts(row, root, pool_id)
        date = row.get("updatedAt")
        folder_dates[parts] = date / 1000 if type(date) in (int, float) else None
        if not filtered:
            ensure(parts)

    seen_files = set()
    for row in catalog["files"]:
        parts = relative_parts(row, root, pool_id)
        if not parts or parts in seen_files or row.get("isTrashed") is not False:
            raise ExportError("INVALID_CATALOG", "Invalid or duplicate file in active catalog.")
        seen_files.add(parts)
        baseline_count += 1
        ref = row.get("accountRef")
        if not isinstance(ref, str) or not re.fullmatch(r"acc_[0-9a-f]{8}", ref):
            raise ExportError("INVALID_CATALOG", "Invalid file account reference.")
        if (includes and ref not in includes) or ref in excludes:
            continue
        size = row.get("sizeBytes")
        if type(size) is not int or size < 0 or row.get("name") != parts[-1]:
            raise ExportError("INVALID_CATALOG", "Invalid file name or size.")
        ensure(parts[:-1])
        date = row.get("updatedAt")
        nodes[parts[:-1]]["files"].append((parts[-1], size, date / 1000 if type(date) in (int, float) else None))
        if ref in matches:
            matches[ref] += 1

    file_count = sum(len(node["files"]) for node in nodes.values())
    if filtered and not file_count:
        raise ExportError("EMPTY_ACCOUNT_FILTER", f"0 of {baseline_count} files matched the account filter", 4)
    for parts in sorted(nodes, key=len, reverse=True):
        node = nodes[parts]
        node["date"] = folder_dates.get(parts)
        node["children"].sort()
        node["files"].sort(key=lambda item: item[0])
        node["size"] = sum(item[1] for item in node["files"]) + sum(nodes[child]["size"] for child in node["children"])

    directories = {}
    pending = [((), "", 0)]
    while pending:
        parts, parent_id, depth = pending.pop()
        node = nodes[parts]
        raw = not parts
        parent = {"type": "directory", "name": "..", "date_formatted": "", "size_formatted": "", "path": ".."}
        if raw:
            parent.update(date="", size="")
        items = [parent]
        children = []
        for index, child in enumerate(node["children"], 1):
            child_node = nodes[child]
            child_id = f"{parent_id}{chr(ord('a') + depth)}{index}"
            entry = {"type": "directory", "name": child[-1], "date_formatted": format_date(child_node["date"]),
                     "size_formatted": format_size(child_node["size"]), "path": "\\".join(child), "directory_id": child_id}
            if raw:
                entry.update(date=child_node["date"] or "N/A", size=child_node["size"])
            items.append(entry)
            children.append((child, child_id, depth + 1))
        for index, (name, size, date) in enumerate(node["files"], 1):
            ext = name.rsplit(".", 1)[-1] if "." in name else ""
            safe_ext = re.sub(r"[^a-zA-Z0-9_-]", "", ext)
            preset = EXTENSION_PRESETS.get(ext.lower(), "default")
            entry = {"type": "file", "name": name, "date_formatted": format_date(date),
                     "size_formatted": format_size(size), "icon_classes": f"icon icon-{safe_ext} icon-{preset}", "item_id": index}
            if raw:
                entry.update(date=date or "N/A", size=size or "N/A")
            items.append(entry)
        directories["\\".join(parts) if parts else "."] = items
        pending.extend(reversed(children))
    warnings = [{"code": "ACCOUNT_NO_MATCHES", "accountRef": ref} for ref, count in matches.items() if not count]
    return {"version": version, "directories": directories}, file_count, len(nodes) - 1, nodes[()]["size"], warnings
