import base64
from datetime import datetime
from html import escape
import json
from pathlib import Path

from tree import format_size


ASSETS = Path(__file__).parent / "assets"
VARIANTS = ("multi-page_json", "multi-page_dom", "single-file_dom")


def json_text(data):
    return json.dumps(data, ensure_ascii=True, separators=(",", ":")).replace("<", "\\u003c")


def header(title, file_count, folder_count, total_bytes, generated_at):
    date = datetime.fromtimestamp(generated_at / 1000).strftime("%d/%m/%Y %I:%M %p")
    return (f'<div class="header"><h1>{escape(title)}</h1>'
            f'<span>{file_count} files in {folder_count} folders ({format_size(total_bytes)})</span>'
            f'<span class="info">Generated with <a href="https://github.com/4163/snap">snap</a> at {date}</span>'
            '<span class="info">Search patterns:</span><div class="info">'
            '<span>Everything: [ &gt;* item-name ]</span><span>Folders only: [ &gt;*folder item-name ]</span>'
            '<span>Files only: [ &gt;*file item-name ]</span></div></div>')


def root_listing(data):
    rows = ['<ul id="files" class="view-tiles" data-path="root">']
    for item in data["directories"]["."]:
        if item["name"] == "..":
            continue
        directory = item["type"] == "directory"
        href = f'#{item["directory_id"]}' if directory else "#"
        classes = "icon icon-directory" if directory else item["icon_classes"]
        rows.append(f'<li><a href="{escape(href, quote=True)}" class="{escape(classes, quote=True)}" '
                    f'title="{escape(item["name"], quote=True)}"><span class="name">{escape(item["name"])}</span>'
                    f'<span class="date">{escape(item["date_formatted"])}</span>'
                    f'<span class="size">{escape(item["size_formatted"])}</span></a></li>')
    rows.append('</ul>')
    return "\n".join(rows)


def render_entries(data, title, file_count, folder_count, total_bytes, generated_at, variants):
    common_header = header(title, file_count, folder_count, total_bytes, generated_at)
    listing = root_listing(data)
    serialized = json_text(data)
    stylesheet = (ASSETS / "snap-style.css").read_text(encoding="utf-8")
    script = (ASSETS / "snap-script.js").read_text(encoding="utf-8")
    favicon = (ASSETS / "icon-favicon.png").read_bytes()
    entries = {}
    for variant in variants:
        external_json = variant == "multi-page_json"
        standalone = variant == "single-file_dom"
        metadata = (f'<meta name="jsonVersion" content="{escape(data["version"], quote=True)}">' if external_json else "")
        cache = "" if external_json else f'<script id="dom-cache" type="application/json">{serialized}</script>'
        snippet = "\n".join(value for value in (metadata, common_header, listing, cache) if value)
        if standalone:
            icon_url = "data:image/png;base64," + base64.b64encode(favicon).decode("ascii")
            assets = f'<style>{stylesheet}</style><script>{script}</script>'
        else:
            icon_url = "icon-favicon.png"
            assets = '<link rel="stylesheet" href="snap-style.css"><script src="snap-script.js" defer></script>'
        json_path = '<meta name="jsonPath" content="directories.json">' if external_json else ""
        page = f'''<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(title)}</title><link rel="icon" href="{icon_url}">{json_path}{metadata}{assets}</head>
<body class="directory"><input id="search" class="regex-search" type="search" placeholder="Search" autocomplete="off" list="search-patterns" aria-label="Search files and folders">
<datalist id="search-patterns"><option value="&gt;* "><option value="&gt;*folder "><option value="&gt;*file "></datalist>
<div id="wrapper">{common_header}<div class="sliders">
<div><label tabindex="0"><input type="checkbox" class="date-toggle" id="date-toggle" tabindex="-1"><span class="slider"></span></label><span>Show catalog update time</span></div>
<div><label tabindex="0"><input type="checkbox" class="size-toggle" id="size-toggle" tabindex="-1"><span class="slider"></span></label><span>Show file size</span></div></div>
<h1 class="directory-path"><a href="#">~</a> / </h1>{listing}{cache}
<p id="snap-status" role="status" aria-live="polite"></p></div></body></html>
'''
        prefix = variant + "/"
        entries[prefix + ("snap.html" if standalone else "index.html")] = page
        if not standalone:
            entries[prefix + "snippet.html"] = snippet + "\n"
            entries[prefix + "snap-script.js"] = script
            entries[prefix + "snap-style.css"] = stylesheet
            entries[prefix + "icon-favicon.png"] = favicon
        if external_json:
            entries[prefix + "directories.json"] = serialized
    instructions = {
        "multi-page_json": "multi-page_json/index.html needs HTTP serving because it fetches directories.json.",
        "multi-page_dom": "multi-page_dom/index.html opens directly with its adjacent assets.",
        "single-file_dom": "single-file_dom/snap.html opens offline without other files.",
    }
    readme = [title, ""] + [instructions[variant] for variant in variants]
    if any(variant != "single-file_dom" for variant in variants):
        readme.extend(["Multi-page snippet.html contains replacement blocks for an existing snap page.",
                       "Keep the supplied script and stylesheet with multi-page pages."])
    readme.extend(["Dates show catalog updates, not original Drive modification times.",
                   "This is a file list. File names do not download cloud content."])
    entries["README.txt"] = "\n".join(readme) + "\n"
    entries["LICENSE-snap.txt"] = (Path(__file__).parent / "LICENSE-snap.txt").read_text(encoding="utf-8")
    return entries
