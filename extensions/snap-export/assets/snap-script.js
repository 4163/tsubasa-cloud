(() => {
  'use strict';

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function storageGet(key) {
    try { return sessionStorage.getItem(key); } catch { return null; }
  }

  function storageSet(key, value) {
    try { sessionStorage.setItem(key, value); } catch { return; }
  }

  function cachedData(key, value) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('snapExportCache', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('directories');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        let transaction;
        try {
          transaction = db.transaction('directories', value ? 'readwrite' : 'readonly');
          const store = transaction.objectStore('directories');
          const operation = value ? store.put(value, key) : store.get(key);
          operation.onsuccess = () => resolve(operation.result);
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error);
          transaction.oncomplete = () => db.close();
        } catch (error) {
          db.close();
          reject(error);
        }
      };
    });
  }

  async function loadData() {
    const embedded = document.getElementById('dom-cache');
    if (embedded) return JSON.parse(embedded.textContent);
    const path = document.querySelector('meta[name="jsonPath"]')?.content || 'directories.json';
    const version = document.querySelector('meta[name="jsonVersion"]')?.content;
    const key = new URL(path, location.href).href;
    try {
      const stored = await cachedData(key);
      if (version && stored?.version === version) return stored;
    } catch { }
    const response = await fetch(path);
    if (!response.ok) throw new Error(`Cannot load directory data (${response.status}).`);
    const data = await response.json();
    try { await cachedData(key, data); } catch { return data; }
    return data;
  }

  async function start() {
    const status = document.getElementById('snap-status') || element('p', '', '');
    if (!status.parentNode) document.getElementById('wrapper').append(status);
    let data;
    try {
      data = await loadData();
      if (!data?.directories || !Array.isArray(data.directories['.'])) throw new Error('Invalid directory data.');
    } catch {
      status.textContent = document.getElementById('dom-cache')
        ? 'Cannot load directory data.'
        : 'Cannot load directory data. JSON pages need HTTP serving.';
      return;
    }
    const listing = document.getElementById('files');
    const breadcrumb = document.querySelector('.directory-path');
    const search = document.getElementById('search');
    const idToPath = new Map();
    const pathToId = new Map();
    for (const entries of Object.values(data.directories)) {
      for (const entry of entries) {
        if (entry.directory_id) {
          idToPath.set(entry.directory_id, entry.path);
          pathToId.set(entry.path, entry.directory_id);
        }
      }
    }
    let currentPath = '.';
    let renderToken = 0;
    document.body.classList.add('copy-enabled');
    for (const [className, key] of [['date', 'showDate'], ['size', 'showSize']]) {
      const checkbox = document.querySelector(`.${className}-toggle`);
      if (!checkbox) continue;
      checkbox.checked = storageGet(key) === 'true';
      document.documentElement.classList.toggle(`show-${className}`, checkbox.checked);
      checkbox.addEventListener('change', () => {
        document.documentElement.classList.toggle(`show-${className}`, checkbox.checked);
        storageSet(key, String(checkbox.checked));
      });
      checkbox.closest('label').addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        checkbox.click();
      });
    }

    function hashFor(path, itemId) {
      const id = pathToId.get(path) || '';
      return `#${id}${itemId ? `&item=${itemId}` : ''}`;
    }

    function logCurrentPath(path, itemId) {
      history.replaceState(null, '', location.pathname + location.search + hashFor(path, itemId));
    }

    function parentPath(path) {
      const parts = path.split('\\');
      parts.pop();
      return parts.join('\\') || '.';
    }

    async function writeClipboard(text) {
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(text);
          return;
        } catch { }
      }
      const input = element('textarea', '', text);
      input.setAttribute('aria-label', 'Copy path');
      document.body.append(input);
      try {
        input.select();
        if (!document.execCommand('copy')) throw new Error('Clipboard unavailable.');
      } finally {
        input.remove();
      }
    }

    async function copyEntry(entry, folder, control) {
      const path = entry.type === 'directory' ? entry.path : folder;
      const label = path === '.' ? '~/' : `~/${path.replace(/\\/g, '/')}`;
      const hash = hashFor(path, entry.type === 'file' ? entry.item_id : null).slice(1);
      const text = `${label}${entry.type === 'file' ? `${path === '.' ? '' : '/'}${entry.name}` : ''}${hash ? ` {#${hash}}` : ''}`;
      try {
        await writeClipboard(text);
        control.setAttribute('aria-label', 'Copied');
        status.textContent = 'Copied';
      } catch {
        status.textContent = 'Copy failed';
      }
    }

    function itemRow(entry, folder) {
      const row = element('li');
      const directory = entry.type === 'directory';
      const path = entry.name === '..' ? parentPath(folder) : entry.path;
      const anchor = element('a', directory ? 'icon icon-directory' : entry.icon_classes);
      anchor.setAttribute('href', hashFor(directory ? path : folder, directory ? null : entry.item_id));
      anchor.title = entry.name;
      anchor.append(element('span', 'name', entry.name), element('span', 'date', entry.date_formatted), element('span', 'size', entry.size_formatted));
      anchor.addEventListener('click', event => {
        event.preventDefault();
        if (directory) {
          search.value = '';
          navigate(path);
        } else {
          search.value = '';
          navigate(folder, false);
          logCurrentPath(folder, entry.item_id);
          highlight(entry.name);
        }
      });
      if (entry.name !== '..') {
        anchor.dataset.copyType = directory ? 'directory' : 'file';
        anchor.dataset.copyFolderPath = (directory ? entry.path : folder).replace(/\\/g, '/');
        anchor.dataset.copyFolderHash = pathToId.get(directory ? entry.path : folder) || '';
        anchor.dataset.copyItemHash = directory ? '' : String(entry.item_id);
        const control = element('span', 'copy', '\u2398');
        control.setAttribute('role', 'button');
        control.tabIndex = 0;
        control.title = 'Copy path and hash';
        control.setAttribute('aria-label', 'Copy path and hash');
        const copy = event => {
          event.preventDefault();
          event.stopPropagation();
          void copyEntry(entry, folder, control);
        };
        control.addEventListener('click', copy);
        control.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') copy(event);
        });
        anchor.append(control);
      }
      row.append(anchor);
      return row;
    }

    function highlight(name) {
      for (const anchor of listing.querySelectorAll('a')) {
        const selected = anchor.title === name;
        anchor.classList.toggle('highlight', selected);
        if (selected) anchor.scrollIntoView({ block: 'nearest' });
      }
    }

    function breadcrumbs(path) {
      breadcrumb.replaceChildren();
      const root = element('a', '', '~');
      root.href = '#';
      root.onclick = event => { event.preventDefault(); search.value = ''; navigate('.'); };
      breadcrumb.append(root, document.createTextNode(' / '));
      if (path === '.') return;
      const parts = path.split('\\');
      parts.forEach((name, index) => {
        const link = element('a', '', name);
        const target = parts.slice(0, index + 1).join('\\');
        link.href = hashFor(target);
        link.onclick = event => { event.preventDefault(); search.value = ''; navigate(target); };
        breadcrumb.append(link, document.createTextNode(' / '));
      });
    }

    function navigate(path, updateHash = true) {
      if (!Object.hasOwn(data.directories, path)) return;
      currentPath = path;
      listing.dataset.path = path === '.' ? 'root' : path;
      const rows = data.directories[path].filter(entry => path !== '.' || entry.name !== '..').map(entry => ({ entry, path }));
      void renderRows(rows);
      breadcrumbs(path);
      if (updateHash) logCurrentPath(path);
    }

    async function renderRows(rows) {
      const token = ++renderToken;
      listing.replaceChildren();
      for (let offset = 0; offset < rows.length; offset += 100) {
        if (token !== renderToken) return;
        const fragment = document.createDocumentFragment();
        for (const row of rows.slice(offset, offset + 100)) {
          fragment.append(row.entry ? itemRow(row.entry, row.path) : element('li', 'directory-header', row.heading));
        }
        listing.append(fragment);
        if (offset + 100 < rows.length) await new Promise(resolve => requestAnimationFrame(resolve));
      }
      const itemId = location.hash.split('&item=')[1];
      if (itemId) {
        const entry = data.directories[currentPath].find(item => String(item.item_id) === itemId);
        if (entry) highlight(entry.name);
      }
    }

    function searchEntries() {
      const value = search.value;
      const prefix = ['>*folder ', '>*file ', '>* '].find(pattern => value.startsWith(pattern));
      const term = prefix ? value.slice(prefix.length) : value;
      let pattern;
      try { pattern = new RegExp(term, 'i'); } catch { status.textContent = 'Invalid search pattern'; return; }
      status.textContent = '';
      if (!value) { navigate(currentPath); return; }
      const rows = [];
      const paths = prefix ? Object.keys(data.directories) : [currentPath];
      for (const path of paths) {
        const entries = data.directories[path].filter(entry => entry.name !== '..' && pattern.test(entry.name)
          && (prefix !== '>*folder ' || entry.type === 'directory') && (prefix !== '>*file ' || entry.type === 'file'));
        if (!entries.length) continue;
        if (prefix) {
          rows.push({ heading: path === '.' ? '~/ ' : `~/ ${path.replace(/\\/g, ' / ')}` });
        }
        for (const entry of entries) rows.push({ entry, path });
      }
      void renderRows(rows);
    }

    function fromHash() {
      const params = location.hash.slice(1).split('&item=');
      const path = idToPath.get(params[0]) || '.';
      navigate(path, false);
      if (params[1]) {
        const entry = data.directories[path].find(item => String(item.item_id) === params[1]);
        if (entry) highlight(entry.name);
      }
    }

    search.addEventListener('input', searchEntries);
    search.addEventListener('keyup', searchEntries);
    window.addEventListener('hashchange', fromHash);
    fromHash();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { void start(); });
  else void start();
})();
