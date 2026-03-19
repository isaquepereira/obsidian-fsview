import {
  App,
  Plugin,
  PluginSettingTab,
  Setting,
  MarkdownPostProcessorContext,
} from "obsidian";
import * as fs from "fs";
import * as nodePath from "path";
import * as os from "os";

// Electron shell for opening Finder
const { shell } = (window as any).require("electron");

// ─── Types ────────────────────────────────────────────────────────────────────

interface FsQuerySettings {
  defaultRecursive: boolean;
  showHidden: boolean;
  maxResults: number;
}

const DEFAULT_SETTINGS: FsQuerySettings = {
  defaultRecursive: false,
  showHidden: false,
  maxResults: 500,
};

interface QueryOptions {
  path: string;
  recursive: boolean;
  type: "files" | "folders" | "all";
  ext?: string[];
  pattern?: RegExp;
  depth: number;
  maxResults: number;
  showHidden: boolean;
  sort: "name" | "modified" | "size";
  order: "asc" | "desc";
}

interface ScanEntry {
  fullPath: string;
  name: string;
  isDir: boolean;
  relativePath: string;
  modified: Date;
  size: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function expandPath(p: string): string {
  if (p.startsWith("~")) {
    return nodePath.join(os.homedir(), p.slice(1));
  }
  return p;
}

function scanDirectory(
  dirPath: string,
  options: QueryOptions,
  rootPath: string,
  currentDepth = 0
): ScanEntry[] {
  let results: ScanEntry[] = [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return results; // permission errors, skip silently
  }

  for (const entry of entries) {
    if (!options.showHidden && entry.name.startsWith(".")) continue;
    if (results.length >= options.maxResults) break;

    const fullPath = nodePath.join(dirPath, entry.name);
    const relativePath = fullPath.replace(rootPath, "").replace(/^\//, "");
    const isDir = entry.isDirectory();

    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }

    const entryData: ScanEntry = {
      fullPath,
      name: entry.name,
      isDir,
      relativePath,
      modified: stat.mtime,
      size: stat.size,
    };

    const matchesType =
      options.type === "all" ||
      (options.type === "folders" && isDir) ||
      (options.type === "files" && !isDir);

    const matchesExt =
      !options.ext ||
      options.ext.length === 0 ||
      isDir ||
      options.ext.includes(nodePath.extname(entry.name).toLowerCase());

    const matchesPattern =
      !options.pattern || options.pattern.test(entry.name);

    if (matchesType && matchesExt && matchesPattern) {
      results.push(entryData);
    }

    // Recurse into subdirectories
    if (isDir && currentDepth < options.depth) {
      const children = scanDirectory(
        fullPath,
        options,
        rootPath,
        currentDepth + 1
      );
      results = results.concat(children);
    }
  }

  return results;
}

function sortEntries(entries: ScanEntry[], options: QueryOptions): ScanEntry[] {
  return [...entries].sort((a, b) => {
    let cmp = 0;
    if (options.sort === "name") {
      cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    } else if (options.sort === "modified") {
      cmp = a.modified.getTime() - b.modified.getTime();
    } else if (options.sort === "size") {
      cmp = a.size - b.size;
    }
    return options.order === "desc" ? -cmp : cmp;
  });
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ─── Plugin ───────────────────────────────────────────────────────────────────

export default class FsQueryPlugin extends Plugin {
  settings: FsQuerySettings;

  async onload() {
    await this.loadSettings();

    this.registerMarkdownCodeBlockProcessor(
      "fsquery",
      (source, el, ctx) => this.renderFsQuery(source, el, ctx)
    );

    this.addSettingTab(new FsQuerySettingTab(this.app, this));

    // Inject styles
    this.injectStyles();
  }

  // ─── Parser ─────────────────────────────────────────────────────────────────

  parseOptions(source: string): QueryOptions | { error: string } {
    const raw: Record<string, string> = {};

    for (const line of source.trim().split("\n")) {
      const colonIdx = line.indexOf(":");
      if (colonIdx === -1) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const value = line.slice(colonIdx + 1).trim();
      if (key) raw[key] = value;
    }

    if (!raw.path) {
      return { error: "Missing required field: `path`" };
    }

    const expandedPath = expandPath(raw.path);

    if (!fs.existsSync(expandedPath)) {
      return { error: `Path not found: ${expandedPath}` };
    }

    if (!fs.statSync(expandedPath).isDirectory()) {
      return { error: `Path is not a directory: ${expandedPath}` };
    }

    // type
    const typeRaw = (raw.type ?? "all").toLowerCase();
    let type: "files" | "folders" | "all" = "all";
    if (typeRaw === "files" || typeRaw === "file") type = "files";
    else if (typeRaw === "folders" || typeRaw === "folder") type = "folders";

    // recursive / depth
    const recursive = raw.recursive
      ? raw.recursive.toLowerCase() === "true"
      : this.settings.defaultRecursive;

    const depth = raw.depth
      ? parseInt(raw.depth, 10)
      : recursive
      ? Infinity
      : 0;

    // extensions
    const ext =
      raw.ext
        ?.split(",")
        .map((e) => e.trim().toLowerCase())
        .map((e) => (e.startsWith(".") ? e : "." + e))
        .filter(Boolean) ?? undefined;

    // pattern
    let pattern: RegExp | undefined;
    if (raw.pattern) {
      try {
        pattern = new RegExp(raw.pattern, "i");
      } catch {
        return { error: `Invalid pattern regex: ${raw.pattern}` };
      }
    }

    // sort
    const sortRaw = (raw.sort ?? "name").toLowerCase();
    const sort =
      sortRaw === "modified"
        ? "modified"
        : sortRaw === "size"
        ? "size"
        : "name";

    const order = (raw.order ?? "asc").toLowerCase() === "desc" ? "desc" : "asc";

    const maxResults = raw.limit
      ? parseInt(raw.limit, 10)
      : this.settings.maxResults;

    const showHidden = raw.hidden
      ? raw.hidden.toLowerCase() === "true"
      : this.settings.showHidden;

    return {
      path: expandedPath,
      recursive,
      type,
      ext,
      pattern,
      depth,
      maxResults,
      showHidden,
      sort,
      order,
    };
  }

  // ─── Renderer ────────────────────────────────────────────────────────────────

  renderFsQuery(
    source: string,
    el: HTMLElement,
    _ctx: MarkdownPostProcessorContext
  ) {
    const container = el.createDiv({ cls: "fsquery-container" });

    const options = this.parseOptions(source);

    if ("error" in options) {
      const errDiv = container.createDiv({ cls: "fsquery-error" });
      errDiv.createSpan({ text: "⚠️  " });
      errDiv.createSpan({ text: options.error });
      return;
    }

    let entries = scanDirectory(options.path, options, options.path);
    entries = sortEntries(entries, options);

    // ── Header ──
    const header = container.createDiv({ cls: "fsquery-header" });

    const pathSpan = header.createDiv({ cls: "fsquery-path" });
    pathSpan.createSpan({ cls: "fsquery-path-icon", text: "󰉋 " });
    const pathLink = pathSpan.createEl("a", {
      cls: "fsquery-path-link",
      text: options.path,
    });
    pathLink.addEventListener("click", (e) => {
      e.preventDefault();
      shell.openPath(options.path);
    });

    const meta = header.createDiv({ cls: "fsquery-meta" });
    meta.createSpan({
      cls: "fsquery-count",
      text: `${entries.length}${entries.length >= options.maxResults ? "+" : ""} items`,
    });

    if (entries.length === 0) {
      container.createDiv({ cls: "fsquery-empty", text: "No results found." });
      return;
    }

    // ── List ──
    const list = container.createEl("ul", { cls: "fsquery-list" });

    for (const entry of entries) {
      const item = list.createEl("li", {
        cls: `fsquery-item ${entry.isDir ? "fsquery-item--dir" : "fsquery-item--file"}`,
      });

      const link = item.createEl("a", { cls: "fsquery-link" });
      link.createSpan({
        cls: "fsquery-icon",
        text: entry.isDir ? "📁" : getFileIcon(entry.name),
      });
      link.createSpan({ cls: "fsquery-name", text: entry.name });

      link.addEventListener("click", (e) => {
        e.preventDefault();
        if (entry.isDir) {
          // Opens the folder in Finder
          shell.openPath(entry.fullPath);
        } else {
          // Reveals the file in Finder (highlights it)
          shell.showItemInFolder(entry.fullPath);
        }
      });

      // Show relative parent path for nested results
      const relDir = nodePath.dirname(entry.relativePath);
      if (relDir && relDir !== ".") {
        item.createSpan({
          cls: "fsquery-relpath",
          text: relDir,
        });
      }

      // Size for files
      if (!entry.isDir) {
        item.createSpan({
          cls: "fsquery-size",
          text: formatSize(entry.size),
        });
      }
    }

    // ── Truncation notice ──
    if (entries.length >= options.maxResults) {
      container.createDiv({
        cls: "fsquery-truncated",
        text: `Results capped at ${options.maxResults}. Add \`limit: N\` to increase.`,
      });
    }
  }

  // ─── Styles ──────────────────────────────────────────────────────────────────

  injectStyles() {
    const styleEl = document.createElement("style");
    styleEl.id = "fsquery-styles";
    styleEl.textContent = CSS;
    document.head.appendChild(styleEl);
  }

  // ─── Settings ────────────────────────────────────────────────────────────────

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

// ─── File icon helper ─────────────────────────────────────────────────────────

function getFileIcon(name: string): string {
  const ext = nodePath.extname(name).toLowerCase();
  const map: Record<string, string> = {
    ".pdf": "📕",
    ".doc": "📝", ".docx": "📝",
    ".xls": "📊", ".xlsx": "📊",
    ".ppt": "📑", ".pptx": "📑",
    ".png": "🖼", ".jpg": "🖼", ".jpeg": "🖼", ".gif": "🖼", ".webp": "🖼", ".svg": "🖼",
    ".mp4": "🎬", ".mov": "🎬", ".avi": "🎬", ".mkv": "🎬",
    ".mp3": "🎵", ".wav": "🎵", ".flac": "🎵", ".aac": "🎵",
    ".zip": "🗜", ".tar": "🗜", ".gz": "🗜", ".rar": "🗜",
    ".js": "⚙️", ".ts": "⚙️", ".py": "⚙️", ".rb": "⚙️", ".sh": "⚙️",
    ".fig": "🎨", ".sketch": "🎨",
    ".md": "📋", ".txt": "📋",
  };
  return map[ext] ?? "📄";
}

// ─── CSS ─────────────────────────────────────────────────────────────────────

const CSS = `
.fsquery-container {
  font-family: var(--font-interface);
  font-size: var(--font-small);
  border: 1px solid var(--background-modifier-border);
  border-radius: 8px;
  overflow: hidden;
  margin: 8px 0;
}

.fsquery-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  background: var(--background-secondary);
  border-bottom: 1px solid var(--background-modifier-border);
  gap: 8px;
}

.fsquery-path {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
  min-width: 0;
}

.fsquery-path-icon {
  flex-shrink: 0;
  opacity: 0.6;
}

.fsquery-path-link {
  color: var(--text-muted) !important;
  text-decoration: none !important;
  font-size: 11px;
  font-family: var(--font-monospace);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}

.fsquery-path-link:hover {
  color: var(--text-accent) !important;
  text-decoration: underline !important;
}

.fsquery-meta {
  flex-shrink: 0;
}

.fsquery-count {
  font-size: 11px;
  color: var(--text-faint);
  background: var(--background-modifier-border);
  padding: 2px 8px;
  border-radius: 10px;
  white-space: nowrap;
}

.fsquery-list {
  list-style: none !important;
  margin: 0 !important;
  padding: 0 !important;
  max-height: 400px;
  overflow-y: auto;
}

.fsquery-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 12px;
  border-bottom: 1px solid var(--background-modifier-border-hover);
  transition: background 0.1s ease;
}

.fsquery-item:last-child {
  border-bottom: none;
}

.fsquery-item:hover {
  background: var(--background-modifier-hover);
}

.fsquery-link {
  display: flex;
  align-items: center;
  gap: 6px;
  text-decoration: none !important;
  color: var(--text-normal) !important;
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.fsquery-link:hover .fsquery-name {
  color: var(--text-accent) !important;
  text-decoration: underline !important;
}

.fsquery-icon {
  flex-shrink: 0;
  font-size: 13px;
  line-height: 1;
}

.fsquery-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--font-small);
}

.fsquery-item--dir .fsquery-name {
  font-weight: 500;
}

.fsquery-relpath {
  font-size: 10px;
  color: var(--text-faint);
  font-family: var(--font-monospace);
  white-space: nowrap;
  flex-shrink: 0;
  margin-left: auto;
  padding-left: 8px;
}

.fsquery-size {
  font-size: 10px;
  color: var(--text-faint);
  font-family: var(--font-monospace);
  white-space: nowrap;
  flex-shrink: 0;
  margin-left: 4px;
}

.fsquery-error {
  padding: 12px;
  color: var(--text-error);
  background: var(--background-modifier-error);
  border-radius: 6px;
  font-size: var(--font-small);
}

.fsquery-empty {
  padding: 16px 12px;
  color: var(--text-faint);
  text-align: center;
  font-style: italic;
}

.fsquery-truncated {
  padding: 6px 12px;
  font-size: 11px;
  color: var(--text-faint);
  background: var(--background-secondary);
  border-top: 1px solid var(--background-modifier-border);
  text-align: center;
}
`;

// ─── Settings Tab ─────────────────────────────────────────────────────────────

class FsQuerySettingTab extends PluginSettingTab {
  plugin: FsQueryPlugin;

  constructor(app: App, plugin: FsQueryPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "fsquery Settings" });

    new Setting(containerEl)
      .setName("Recursive by default")
      .setDesc("Scan subfolders unless overridden in the code block.")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.defaultRecursive)
          .onChange(async (v) => {
            this.plugin.settings.defaultRecursive = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Show hidden files")
      .setDesc("Include files and folders starting with a dot.")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.showHidden)
          .onChange(async (v) => {
            this.plugin.settings.showHidden = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Max results")
      .setDesc("Default cap on the number of results per query.")
      .addText((t) =>
        t
          .setValue(String(this.plugin.settings.maxResults))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) {
              this.plugin.settings.maxResults = n;
              await this.plugin.saveSettings();
            }
          })
      );
  }
}
