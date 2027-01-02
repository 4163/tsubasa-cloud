from datetime import datetime
from html import escape
import json

from single_file_template import CSS_PAYLOAD, FAVICON_DATA_URI, JS_PAYLOAD
from tree import format_size


VARIANTS = ("multi-page_json", "multi-page_dom", "single-file_dom")


def json_text(data):
    return json.dumps(data, ensure_ascii=True, separators=(",", ":"))


def dom_cache_text(data):
    return json_text(data).replace("<", "\\u003c")


def header(title, file_count, folder_count, total_bytes, generated_at):
    date = datetime.fromtimestamp(generated_at / 1000).strftime("%d/%m/%Y %I:%M %p")
    return (
        '      <div class="header">\n'
        '        <h1>\n'
        f'          {escape(title)}\n'
        '        </h1>\n'
        f'        <span>{file_count} files in {folder_count} folders ({format_size(total_bytes)})</span>\n'
        f'        <span class="info">Generated with <a href="https://github.com/4163/snap" target="_blank">snap</a> at {date}</span>\n'
        '        <span class="info">Search patterns:</span>\n'
        '        <div class="info">\n'
        '          <span>Everything: [ >* item-name ]</span>\n'
        '          <span>Folders only: [ >*folder item-name ]</span>\n'
        '          <span>Files only: [ >*file item-name ]</span>\n'
        '        </div>\n'
        '      </div>'
    )


def root_listing(data):
    rows = ['      <ul id="files" class="view-tiles" data-path="root">']
    for item in data["directories"]["."]:
        if item["name"] == "..":
            continue
        if item["type"] == "directory":
            href = item["path"]
            classes = "icon icon-directory"
        else:
            href = "/"
            classes = item["icon_classes"]
        rows.append(
            f'        <li><a href="{escape(href, quote=True)}" class="{escape(classes, quote=True)}" '
            f'title="{escape(item["name"], quote=True)}">'
            f'<span class="name">{escape(item["name"])}</span>'
            f'<span class="date">{escape(item["date_formatted"])}</span>'
            f'<span class="size">{escape(item["size_formatted"])}</span></a></li>'
        )
    rows.append("      </ul>")
    return "\n".join(rows)


def single_file_page(title, common_header, listing, cache_json):
    return (
        '<!DOCTYPE html>\n'
        '<html lang="en">\n'
        '<head>\n'
        '    <meta charset="utf-8">\n'
        '    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">\n'
        f'    <title>{escape(title)}</title>\n'
        f'    <link rel="icon" type="image/png" href="{FAVICON_DATA_URI}">\n'
        f'    <style>{CSS_PAYLOAD}</style>\n'
        '    <script>\n'
        '        (function() {\n'
        f'            var script = atob("{JS_PAYLOAD}");\n'
        '            eval(script);\n'
        '        })();\n'
        '    </script>\n'
        '</head>\n'
        '<body class="directory">\n'
        '    <input id="search" class="regex-search" type="text" placeholder="Search" autocomplete="off" list="search-patterns">\n'
        '    <datalist id="search-patterns">\n'
        '      <option value=">* ">\n'
        '      <option value=">*file ">\n'
        '      <option value=">*folder ">\n'
        '    </datalist>\n'
        '    <div id="wrapper">\n'
        '      <!--\n'
        '      <div class="drive">\n'
        '        <a href="page-1.html" class="active">snap page 1</a>\n'
        '        <a href="page-2.html">snap page 2</a>\n'
        '      </div>\n'
        '      -->\n'
        f'{common_header}\n'
        '      <div class="sliders">\n'
        '        <div>\n'
        '          <label>\n'
        '            <input type="checkbox" class="date-toggle" id="date-toggle" name="date-toggle" tabindex="-1" autocomplete="off">\n'
        '            <span class="slider" id="slider-date"></span>\n'
        '          </label>\n'
        '          <span>Show date modified</span>\n'
        '        </div>\n'
        '        <div>\n'
        '          <label>\n'
        '            <input type="checkbox" class="size-toggle" id="size-toggle" name="size-toggle" tabindex="-1" autocomplete="off">\n'
        '            <span class="slider" id="slider-size"></span>\n'
        '          </label>\n'
        '          <span>Show file size</span>\n'
        '        </div>\n'
        '      </div>\n'
        '      <h1 class="directory-path">\n'
        '        <a href="/">~</a> / \n'
        '      </h1>\n'
        f'{listing}\n'
        f'      <script id="dom-cache" type="application/json">{cache_json}</script>\n'
        '    </div>\n'
        '</body>\n'
        '</html>\n'
    )


def render_entries(data, title, file_count, folder_count, total_bytes, generated_at, variants):
    common_header = header(title, file_count, folder_count, total_bytes, generated_at)
    listing = root_listing(data)
    raw_json = json_text(data)
    cache_json = dom_cache_text(data)
    entries = {}
    for variant in variants:
        prefix = variant + "/"
        if variant == "multi-page_json":
            entries[prefix + "directories.json"] = raw_json
            entries[prefix + "snap.html"] = (
                f'    <meta name="jsonVersion" content="{escape(data["version"], quote=True)}">\n\n'
                f'{common_header}\n\n'
                f'{listing}\n'
            )
        elif variant == "multi-page_dom":
            entries[prefix + "snap.html"] = (
                f'{common_header}\n\n'
                f'{listing}\n\n'
                f'      <script id="dom-cache" type="application/json">{cache_json}</script>\n'
            )
        elif variant == "single-file_dom":
            entries[prefix + "snap.html"] = single_file_page(title, common_header, listing, cache_json)
    return entries
