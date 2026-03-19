/*
 * fsview — Obsidian Plugin v2.2.0
 * Interactive, lazily-loaded file system tree inside any note.
 */
'use strict';

var obsidian = require('obsidian');
var fs       = require('fs');
var nodePath = require('path');
var os       = require('os');
var child    = require('child_process');

// ─── Utilities ────────────────────────────────────────────────────────────────

function expandPath(p) {
  return p.startsWith('~') ? nodePath.join(os.homedir(), p.slice(1)) : p;
}

function formatSize(bytes) {
  if (bytes < 1024)    return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function fileIcon(name) {
  const ext = nodePath.extname(name).toLowerCase();
  const map = {
    '.pdf': '📕',
    '.doc': '📝', '.docx': '📝',
    '.xls': '📊', '.xlsx': '📊',
    '.ppt': '📑', '.pptx': '📑',
    '.png': '🖼', '.jpg':  '🖼', '.jpeg': '🖼',
    '.gif': '🖼', '.webp': '🖼', '.svg':  '🖼',
    '.mp4': '🎬', '.mov':  '🎬', '.avi':  '🎬', '.mkv': '🎬',
    '.mp3': '🎵', '.wav':  '🎵', '.flac': '🎵', '.aac': '🎵',
    '.zip': '🗜', '.tar':  '🗜', '.gz':   '🗜', '.rar': '🗜',
    '.js':  '⚙️', '.ts':   '⚙️', '.py':   '⚙️', '.sh':  '⚙️',
    '.fig': '🎨', '.sketch': '🎨',
    '.md':  '📋', '.txt':  '📋',
  };
  return map[ext] || '📄';
}

// ─── Sorting ─────────────────────────────────────────────────────────────────

function sortNodes(nodes, options) {
  return [...nodes].sort((a, b) => {
    if (options.sort === 'name' && a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let cmp = 0;
    switch (options.sort) {
      case 'modified': cmp = a.modified.getTime() - b.modified.getTime(); break;
      case 'created':  cmp = a.created.getTime()  - b.created.getTime();  break;
      case 'size':     cmp = a.size - b.size; break;
      default: cmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }); break;
    }
    return options.order === 'desc' ? -cmp : cmp;
  });
}

// ─── One-level scanner ───────────────────────────────────────────────────────
// Reads a single directory only. Children are loaded on demand when expanded.

function scanOne(dirPath, options) {
  let dirents;
  try {
    dirents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }

  const nodes = [];
  for (const dirent of dirents) {
    if (!options.showHidden && dirent.name.startsWith('.')) continue;

    const fullPath = nodePath.join(dirPath, dirent.name);
    const isDir    = dirent.isDirectory();

    let stat;
    try { stat = fs.statSync(fullPath); } catch { continue; }

    const matchesType =
      options.type === 'all' ||
      (options.type === 'folders' && isDir) ||
      (options.type === 'files'   && !isDir);

    const matchesExt =
      !options.ext || options.ext.length === 0 || isDir ||
      options.ext.includes(nodePath.extname(dirent.name).toLowerCase());

    const matchesPattern = !options.pattern || options.pattern.test(dirent.name);

    if (!matchesType || !matchesExt || !matchesPattern) continue;

    // Peek one level to know if this dir has expandable children
    let hasChildren = false;
    if (isDir) {
      try {
        const peek = fs.readdirSync(fullPath, { withFileTypes: true });
        hasChildren = peek.some(d => options.showHidden || !d.name.startsWith('.'));
      } catch { /* inaccessible — show as leaf */ }
    }

    nodes.push({
      name: dirent.name, fullPath, isDir, hasChildren,
      modified: stat.mtime, created: stat.birthtime, size: stat.size,
    });
  }

  return sortNodes(nodes, options);
}

// ─── CSS ─────────────────────────────────────────────────────────────────────

const PLUGIN_CSS = `
/* ─────────────────────────────────────────────────────────────────────────────
   NUCLEAR RESET
   Obsidian's .markdown-rendered ul/li rules (padding-left, list-style, margin)
   win on specificity over our class selectors. We must match or beat them.
───────────────────────────────────────────────────────────────────────────── */
.markdown-rendered .fsview-container ul,
.markdown-rendered .fsview-container li,
.markdown-rendered .fsview-container ol,
.markdown-preview-view .fsview-container ul,
.markdown-preview-view .fsview-container li,
.fsview-container ul,
.fsview-container li {
  all: unset !important;
  display: block !important;
  box-sizing: border-box !important;
  list-style: none !important;
  padding: 0 !important;
  margin: 0 !important;
  border: none !important;
  background: transparent !important;
  line-height: inherit !important;
}

/* ── Wrap ──────────────────────────────────────────────────────────────────── */
.fsview-wrap {
  margin-top: 28px;   /* clear Obsidian's floating </> edit button */
  margin-bottom: 4px;
  padding: 0 !important;
  box-sizing: border-box;
  width: 100%;
}

/* ── Container ─────────────────────────────────────────────────────────────── */
.fsview-container {
  font-family: var(--font-interface);
  font-size: var(--font-small);
  color: var(--text-normal);
  border: 1px solid var(--background-modifier-border);
  border-radius: var(--radius-m, 8px);
  overflow: hidden;
  box-sizing: border-box;
  width: 100%;
  background: var(--background-primary);
}

/* ── Header ─────────────────────────────────────────────────────────────────── */
.fsview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  gap: 8px;
  background: var(--background-secondary);
  border-bottom: 1px solid var(--background-modifier-border);
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
}
.fsview-path {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
  min-width: 0;
  flex: 1;
}
.fsview-path-icon {
  flex-shrink: 0;
  font-size: 13px;
  line-height: 1;
  opacity: 0.7;
}
.fsview-path-link {
  color: var(--text-muted) !important;
  text-decoration: none !important;
  font-size: 11px;
  font-family: var(--font-monospace);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  min-width: 0;
  line-height: 1.4;
}
.fsview-path-link:hover {
  color: var(--text-accent) !important;
  text-decoration: underline !important;
}

/* ── Count badge ────────────────────────────────────────────────────────────── */
/*
  Uses --text-normal as background and --background-primary as text.
  In light themes: dark bg + light text. In dark themes: light bg + dark text.
  Pure inversion — always readable, always theme-matched.
*/
.fsview-count {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 600;
  font-family: var(--font-interface);
  color: var(--background-primary);
  background: var(--text-normal);
  padding: 2px 9px;
  border-radius: 99px;
  white-space: nowrap;
  letter-spacing: 0.01em;
  line-height: 1.6;
}

/* ── Scroll body ────────────────────────────────────────────────────────────── */
.fsview-body {
  max-height: 400px;
  overflow-y: auto;
  overflow-x: hidden;
  box-sizing: border-box;
  width: 100%;
  padding: 0 !important;
  margin: 0 !important;
}

/* ── Tree root ──────────────────────────────────────────────────────────────── */
.fsview-tree {
  width: 100%;
  padding: 0 !important;
  margin: 0 !important;
}

/* ── Node ───────────────────────────────────────────────────────────────────── */
.fsview-node {
  width: 100%;
  padding: 0 !important;
  margin: 0 !important;
}

/* ── Row ─────────────────────────────────────────────────────────────────────
   Layout (left → right):
     [fsview-indent: depth × 20px]
     [fsview-toggle OR fsview-toggle-spacer: 28px]
     [fsview-link: flex 1, min-width 0]
     [fsview-size: shrink 0]
   Row has NO left padding — all indent is handled by the dedicated span.
   Right padding is fixed at 12px.
───────────────────────────────────────────────────────────────────────────── */
.fsview-row {
  display: flex !important;
  align-items: center;
  padding: 0 12px 0 0 !important;
  margin: 0 !important;
  box-sizing: border-box;
  width: 100%;
  overflow: hidden;
  min-height: 34px;
  border-bottom: 1px solid var(--background-modifier-border-hover);
  transition: background 80ms ease;
  cursor: default;
  background: transparent;
}
.fsview-node:last-child > .fsview-row {
  border-bottom: none;
}
.fsview-row:hover {
  background: var(--background-modifier-hover) !important;
}

/* ── Indent spacer (width set inline per depth) ─────────────────────────────── */
.fsview-indent {
  flex-shrink: 0;
  display: inline-block;
  height: 1px; /* zero-height, just takes up width */
}

/* ── Toggle ─────────────────────────────────────────────────────────────────── */
.fsview-toggle,
.fsview-toggle-spacer {
  flex-shrink: 0;
  width: 28px;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 !important;
  margin: 0 !important;
}
.fsview-toggle {
  cursor: pointer;
  color: var(--text-faint);
  font-size: 9px;
  user-select: none;
  transition: color 80ms, transform 80ms;
  padding-top: 1px !important;
}
.fsview-toggle:hover {
  color: var(--text-muted);
}
.fsview-toggle.is-open {
  color: var(--text-muted);
}

/* ── Link (icon + name) ─────────────────────────────────────────────────────── */
.fsview-link {
  display: flex !important;
  align-items: center;
  gap: 6px;
  text-decoration: none !important;
  color: var(--text-normal) !important;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  cursor: pointer;
  padding: 0 !important;
  margin: 0 !important;
  height: 100%;
}
.fsview-link:hover .fsview-name {
  color: var(--text-accent) !important;
  text-decoration: underline !important;
}
.fsview-icon {
  flex-shrink: 0;
  font-size: 13px;
  line-height: 1;
}
.fsview-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--font-small);
  color: var(--text-normal);
  line-height: 1.4;
}
.fsview-node--dir > .fsview-row .fsview-name {
  font-weight: var(--font-semibold, 600);
}

/* ── File size ───────────────────────────────────────────────────────────────── */
.fsview-size {
  flex-shrink: 0;
  font-size: var(--font-smallest, 10px);
  color: var(--text-faint);
  font-family: var(--font-monospace);
  white-space: nowrap;
  margin-left: 6px;
  line-height: 1;
}

/* ── Children container ─────────────────────────────────────────────────────── */
.fsview-children {
  width: 100%;
  padding: 0 !important;
  margin: 0 !important;
  display: block;
}
/* collapse handled via inline style */

/* ── Footer ──────────────────────────────────────────────────────────────────── */
.fsview-footer {
  padding: 7px 12px;
  font-size: var(--font-smallest, 11px);
  color: var(--text-faint);
  background: var(--background-secondary);
  border-top: 1px solid var(--background-modifier-border);
  text-align: center;
  box-sizing: border-box;
  font-family: var(--font-interface);
}

/* ── Error / empty states ────────────────────────────────────────────────────── */
.fsview-error {
  padding: 12px;
  color: var(--text-error);
  background: var(--background-modifier-error);
  font-size: var(--font-small);
  font-family: var(--font-interface);
}
.fsview-empty {
  padding: 20px 12px;
  color: var(--text-faint);
  text-align: center;
  font-style: italic;
  font-family: var(--font-interface);
  font-size: var(--font-small);
}
`;

// ─── Settings Tab ─────────────────────────────────────────────────────────────

class FsViewSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'fsview Settings' });

    new obsidian.Setting(containerEl)
      .setName('Recursive by default')
      .setDesc('Allow expanding subfolders unless overridden per block.')
      .addToggle(t => t.setValue(this.plugin.settings.defaultRecursive).onChange(async v => {
        this.plugin.settings.defaultRecursive = v; await this.plugin.saveSettings();
      }));

    new obsidian.Setting(containerEl)
      .setName('Show hidden files')
      .setDesc('Include files and folders starting with a dot.')
      .addToggle(t => t.setValue(this.plugin.settings.showHidden).onChange(async v => {
        this.plugin.settings.showHidden = v; await this.plugin.saveSettings();
      }));

    new obsidian.Setting(containerEl)
      .setName('Max results')
      .setDesc('Cap on total visible nodes per query.')
      .addText(t => t.setValue(String(this.plugin.settings.maxResults)).onChange(async v => {
        const n = parseInt(v, 10);
        if (!isNaN(n) && n > 0) { this.plugin.settings.maxResults = n; await this.plugin.saveSettings(); }
      }));

    new obsidian.Setting(containerEl)
      .setName('Start collapsed')
      .setDesc('Render all folders collapsed by default.')
      .addToggle(t => t.setValue(this.plugin.settings.startCollapsed).onChange(async v => {
        this.plugin.settings.startCollapsed = v; await this.plugin.saveSettings();
      }));
  }
}

// ─── Main Plugin ─────────────────────────────────────────────────────────────

const DEFAULT_SETTINGS = {
  defaultRecursive: false,
  showHidden:       false,
  maxResults:       500,
  startCollapsed:   false,
};

const INDENT_PX = 20; // px per depth level

class FsViewPlugin extends obsidian.Plugin {
  async onload() {
    await this.loadSettings();

    const styleEl = document.createElement('style');
    styleEl.id = 'fsview-styles';
    styleEl.textContent = PLUGIN_CSS;
    document.head.appendChild(styleEl);

    this.registerMarkdownCodeBlockProcessor('fsview', (source, el, ctx) => {
      this.render(source, el, ctx);
    });

    this.addSettingTab(new FsViewSettingTab(this.app, this));
  }

  onunload() {
    document.getElementById('fsview-styles')?.remove();
  }

  // ── Parser ────────────────────────────────────────────────────────────────

  parseOptions(source) {
    const raw = {};
    for (const line of source.trim().split('\n')) {
      const i = line.indexOf(':');
      if (i === -1) continue;
      const key = line.slice(0, i).trim().toLowerCase();
      const val = line.slice(i + 1).trim();
      if (key) raw[key] = val;
    }

    if (!raw.path) return { error: 'Missing required field: `path`' };

    const expanded = expandPath(raw.path);
    if (!fs.existsSync(expanded))             return { error: `Path not found: ${expanded}` };
    if (!fs.statSync(expanded).isDirectory()) return { error: `Not a directory: ${expanded}` };

    const typeRaw = (raw.type || 'all').toLowerCase();
    const type =
      (typeRaw === 'files'   || typeRaw === 'file')   ? 'files'   :
      (typeRaw === 'folders' || typeRaw === 'folder') ? 'folders' : 'all';

    const recursive = raw.recursive
      ? raw.recursive.toLowerCase() === 'true'
      : this.settings.defaultRecursive;

    const maxDepth = raw.depth
      ? parseInt(raw.depth, 10)
      : recursive ? Infinity : 0;

    const ext = raw.ext
      ? raw.ext.split(',').map(e => {
          e = e.trim().toLowerCase();
          return e.startsWith('.') ? e : '.' + e;
        }).filter(Boolean)
      : undefined;

    let pattern;
    if (raw.pattern) {
      try   { pattern = new RegExp(raw.pattern, 'i'); }
      catch { return { error: `Invalid regex: ${raw.pattern}` }; }
    }

    const sortRaw = (raw.sort || 'name').toLowerCase();
    const sort =
      sortRaw === 'modified' ? 'modified' :
      sortRaw === 'created'  ? 'created'  :
      sortRaw === 'size'     ? 'size'     : 'name';

    const order      = (raw.order || 'asc').toLowerCase() === 'desc' ? 'desc' : 'asc';
    const maxResults = raw.limit ? parseInt(raw.limit, 10) : this.settings.maxResults;
    const showHidden = raw.hidden
      ? raw.hidden.toLowerCase() === 'true'
      : this.settings.showHidden;
    const collapsed  = raw.collapsed
      ? raw.collapsed.toLowerCase() === 'true'
      : this.settings.startCollapsed;

    return { path: expanded, type, maxDepth, ext, pattern, sort, order, maxResults, showHidden, collapsed };
  }

  // ── Top-level render ──────────────────────────────────────────────────────

  render(source, el, _ctx) {
    const { shell } = window.require('electron');

    // Strip any padding/margin Obsidian puts on the code block container itself
    el.style.cssText = 'padding:0!important;margin:0!important;border:none!important;background:none!important;';

    const options = this.parseOptions(source);

    const wrap = el.createDiv({ cls: 'fsview-wrap' });

    if ('error' in options) {
      wrap.createDiv({ cls: 'fsview-container' })
          .createDiv({ cls: 'fsview-error', text: '⚠️  ' + options.error });
      return;
    }

    // Scan root level only — lazy from here
    const rootNodes = scanOne(options.path, options);

    const container = wrap.createDiv({ cls: 'fsview-container' });

    // ── Header ──
    const header  = container.createDiv({ cls: 'fsview-header' });
    const pathDiv = header.createDiv({ cls: 'fsview-path' });
    pathDiv.createSpan({ cls: 'fsview-path-icon', text: '📂' });
    const pathLink = pathDiv.createEl('a', { cls: 'fsview-path-link', text: options.path });
    pathLink.addEventListener('click', e => { e.preventDefault(); shell.openPath(options.path); });

    const countBadge = header.createSpan({ cls: 'fsview-count', text: `${rootNodes.length} items` });

    if (rootNodes.length === 0) {
      container.createDiv({ cls: 'fsview-empty', text: 'No results found.' });
      return;
    }

    // ── Body ──
    const body   = container.createDiv({ cls: 'fsview-body' });
    const rootUl = body.createEl('ul', { cls: 'fsview-tree' });

    const counterRef = { count: rootNodes.length };
    this.renderNodes(rootNodes, rootUl, options, shell, 0, countBadge, counterRef);
  }

  // ── Node renderer ─────────────────────────────────────────────────────────
  // counterRef = { count } — shared ref so nested lazy loads update the badge.

  renderNodes(nodes, parentUl, options, shell, depth, countBadge, counterRef) {
    for (const node of nodes) {
      const li = parentUl.createEl('li', {
        cls: `fsview-node ${node.isDir ? 'fsview-node--dir' : 'fsview-node--file'}`,
      });

      const row = li.createDiv({ cls: 'fsview-row' });

      // ── Indent spacer ──
      const indent = row.createSpan({ cls: 'fsview-indent' });
      indent.style.width = depth > 0 ? `${depth * INDENT_PX}px` : '0px';

      // ── Toggle / spacer ──
      const canExpand = node.isDir && node.hasChildren && depth < options.maxDepth;

      if (canExpand) {
        let expanded = !options.collapsed;
        let loaded   = false;

        // Always start hidden — we expand explicitly below if needed.
        // Never rely on CSS default; inline style is the only source of truth.
        const toggle     = row.createSpan({ cls: 'fsview-toggle', text: '▶' });
        const childrenUl = li.createEl('ul', { cls: 'fsview-children' });
        childrenUl.style.setProperty('display', 'none', 'important');

        const doExpand = () => {
          if (!loaded) {
            const children = scanOne(node.fullPath, options);
            counterRef.count += children.length;
            countBadge.setText(`${counterRef.count} items`);
            this.renderNodes(children, childrenUl, options, shell, depth + 1, countBadge, counterRef);
            loaded = true;
          }
          childrenUl.style.setProperty('display', 'block', 'important');
          toggle.setText('▼');
          toggle.addClass('is-open');
          expanded = true;
        };

        const doCollapse = () => {
          childrenUl.style.setProperty('display', 'none', 'important');
          toggle.setText('▶');
          toggle.removeClass('is-open');
          expanded = false;
        };

        // Open immediately if not starting collapsed
        if (expanded) doExpand();

        toggle.addEventListener('click', e => {
          e.stopPropagation();
          expanded ? doCollapse() : doExpand();
        });

      } else {
        // No toggle — just keep the column aligned with a spacer
        row.createSpan({ cls: 'fsview-toggle-spacer' });
      }

      // ── Link ──
      const link = row.createEl('a', { cls: 'fsview-link' });
      link.createSpan({ cls: 'fsview-icon', text: node.isDir ? '📁' : fileIcon(node.name) });
      link.createSpan({ cls: 'fsview-name', text: node.name });

      link.addEventListener('click', e => {
        e.preventDefault();
        if (node.isDir) {
          shell.openPath(node.fullPath);
        } else {
          // shell.showItemInFolder() crashes Finder on macOS with special-char paths.
          // `open -R` is the native macOS "reveal in Finder" — always reliable.
          child.execFile('open', ['-R', node.fullPath]);
        }
      });

      if (!node.isDir) {
        row.createSpan({ cls: 'fsview-size', text: formatSize(node.size) });
      }
    }
  }

  // ── Settings ──────────────────────────────────────────────────────────────

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

module.exports = FsViewPlugin;
