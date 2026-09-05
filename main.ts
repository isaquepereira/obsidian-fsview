import {
  App,
  Plugin,
  PluginSettingTab,
  Setting,
  MarkdownPostProcessorContext,
} from "obsidian";
import { RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import * as fs from "fs";
import * as nodePath from "path";
import * as os from "os";

// Electron shell for opening Finder
interface ElectronShell {
  openPath(path: string): Promise<string>;
  showItemInFolder(fullPath: string): void;
}

interface ElectronRequire {
  require(id: "electron"): { shell: ElectronShell };
}

const { shell } = (window as unknown as ElectronRequire).require("electron");

// ─── Types ────────────────────────────────────────────────────────────────────

interface FsQuerySettings {
  defaultRecursive: boolean;
  showHidden: boolean;
  maxResults: number;
  startCollapsed: boolean;
  groupByType: boolean;
}

const DEFAULT_SETTINGS: FsQuerySettings = {
  defaultRecursive: false,
  showHidden: false,
  maxResults: 500,
  startCollapsed: true,
  groupByType: true,
};

interface QueryOptions {
  path: string;
  isFile: boolean;
  recursive: boolean;
  type: "files" | "folders" | "all";
  ext?: string[];
  pattern?: RegExp;
  depth: number;
  maxResults: number;
  showHidden: boolean;
  collapsed: boolean;
  group: boolean;
  sort: "name" | "modified" | "created" | "size";
  order: "asc" | "desc";
}

interface ScanEntry {
  fullPath: string;
  name: string;
  isDir: boolean;
  modified: Date;
  created: Date;
  size: number;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function expandPath(p: string): string {
  if (p.startsWith("~")) {
    return nodePath.join(os.homedir(), p.slice(1));
  }
  return p;
}

// Matches paths written directly in prose/code spans, e.g. `~/Documents/file.pdf` or `/etc/hosts`.
const INLINE_PATH_RE = /^(~\/|\/)\S+/;

// Scans a single directory level (no recursion). Subfolders are only ever
// scanned when the user expands them, so pointing at `~/` stays instant.
// Folders are always kept regardless of type/ext/pattern — those filters only
// decide which files show up as leaves, so you can still navigate into any
// folder to reach a matching descendant.
function scanLevel(
  dirPath: string,
  options: QueryOptions
): { entries: ScanEntry[]; truncated: boolean } {
  let dirEntries: fs.Dirent[];
  try {
    dirEntries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { entries: [], truncated: false };
  }

  const results: ScanEntry[] = [];

  for (const entry of dirEntries) {
    if (!options.showHidden && entry.name.startsWith(".")) continue;

    const isDir = entry.isDirectory();

    if (!isDir) {
      if (options.type === "folders") continue;
      if (
        options.ext &&
        options.ext.length > 0 &&
        !options.ext.includes(nodePath.extname(entry.name).toLowerCase())
      ) {
        continue;
      }
      if (options.pattern && !options.pattern.test(entry.name)) continue;
    }

    const fullPath = nodePath.join(dirPath, entry.name);

    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }

    // Some file systems don't track creation time and report it as epoch 0.
    const created = stat.birthtime.getTime() > 0 ? stat.birthtime : stat.mtime;

    results.push({
      fullPath,
      name: entry.name,
      isDir,
      modified: stat.mtime,
      created,
      size: stat.size,
    });
  }

  const sorted = sortEntries(results, options);

  if (sorted.length > options.maxResults) {
    return { entries: sorted.slice(0, options.maxResults), truncated: true };
  }

  return { entries: sorted, truncated: false };
}

function sortEntries(entries: ScanEntry[], options: QueryOptions): ScanEntry[] {
  return [...entries].sort((a, b) => {
    // Folders group before files regardless of sort field or asc/desc,
    // unless the user turned grouping off.
    if (options.group && a.isDir !== b.isDir) {
      return a.isDir ? -1 : 1;
    }

    let cmp = 0;
    if (options.sort === "name") {
      cmp = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    } else if (options.sort === "modified") {
      cmp = a.modified.getTime() - b.modified.getTime();
    } else if (options.sort === "created") {
      cmp = a.created.getTime() - b.created.getTime();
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
      "fsview",
      (source, el, ctx) => this.renderFsQuery(source, el, ctx)
    );

    this.registerMarkdownPostProcessor((el) => this.processInlineMentions(el));
    this.registerEditorExtension(fsMentionViewPlugin);

    this.addSettingTab(new FsQuerySettingTab(this.app, this));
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

    const pathStat = fs.statSync(expandedPath);
    const isFile = pathStat.isFile();

    if (!isFile && !pathStat.isDirectory()) {
      return { error: `Unsupported path type: ${expandedPath}` };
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
        : sortRaw === "created"
        ? "created"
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

    const collapsed = raw.collapsed
      ? raw.collapsed.toLowerCase() === "true"
      : this.settings.startCollapsed;

    const group = raw.group
      ? raw.group.toLowerCase() === "true"
      : this.settings.groupByType;

    return {
      path: expandedPath,
      isFile,
      recursive,
      type,
      ext,
      pattern,
      depth,
      maxResults,
      showHidden,
      collapsed,
      group,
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

    if (options.isFile) {
      this.renderSingleFile(container, options.path);
      return;
    }

    // ── Header ──
    const header = container.createDiv({ cls: "fsquery-header" });

    const pathSpan = header.createDiv({ cls: "fsquery-path" });
    pathSpan.createSpan({ cls: "fsquery-path-icon", text: "📁 " });
    const pathLink = pathSpan.createEl("a", {
      cls: "fsquery-path-link",
      text: options.path,
    });
    pathLink.addEventListener("click", (e) => {
      e.preventDefault();
      void shell.openPath(options.path);
    });

    const meta = header.createDiv({ cls: "fsquery-meta" });
    const countEl = meta.createSpan({ cls: "fsquery-count" });

    // ── Body (root level; deeper levels are scanned lazily on expand) ──
    const body = container.createDiv({ cls: "fsquery-body" });
    const { entries, truncated } = scanLevel(options.path, options);

    countEl.setText(`${entries.length}${truncated ? "+" : ""} items`);

    if (entries.length === 0) {
      body.createDiv({ cls: "fsquery-empty", text: "No results found." });
      return;
    }

    this.renderLevel(body, entries, options, 0, truncated);
  }

  // Renders one tree level and wires up lazy expand/collapse for any
  // expandable folders in it. Called once for the root, then again (from the
  // toggle's click handler) each time a folder is expanded for the first time.
  renderLevel(
    parent: HTMLElement,
    entries: ScanEntry[],
    options: QueryOptions,
    currentDepth: number,
    truncated: boolean
  ) {
    const list = parent.createEl("ul", { cls: "fsquery-list" });

    for (const entry of entries) {
      const item = list.createEl("li", {
        cls: `fsquery-item ${entry.isDir ? "fsquery-item--dir" : "fsquery-item--file"}`,
      });
      const row = item.createDiv({ cls: "fsquery-row" });

      const expandable = entry.isDir && currentDepth < options.depth;

      if (expandable) {
        const toggle = row.createSpan({ cls: "fsquery-toggle", text: "▶" });
        let childrenBox: HTMLElement | null = null;

        const loadChildren = () => {
          childrenBox = item.createDiv({ cls: "fsquery-children" });
          const { entries: childEntries, truncated: childTruncated } = scanLevel(
            entry.fullPath,
            options
          );
          if (childEntries.length === 0) {
            childrenBox.createDiv({ cls: "fsquery-empty", text: "No results found." });
          } else {
            this.renderLevel(childrenBox, childEntries, options, currentDepth + 1, childTruncated);
          }
        };

        toggle.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!childrenBox) {
            loadChildren();
            toggle.setText("▼");
          } else {
            childrenBox.hidden = !childrenBox.hidden;
            toggle.setText(childrenBox.hidden ? "▶" : "▼");
          }
        });

        if (!options.collapsed) {
          loadChildren();
          toggle.setText("▼");
        }
      } else {
        row.createSpan({ cls: "fsquery-toggle fsquery-toggle--spacer" });
      }

      const link = row.createEl("a", { cls: "fsquery-link" });
      link.createSpan({
        cls: "fsquery-icon",
        text: entry.isDir ? "📁" : getFileIcon(entry.name),
      });
      link.createSpan({ cls: "fsquery-name", text: entry.name });

      link.addEventListener("click", (e) => {
        e.preventDefault();
        if (entry.isDir) {
          // Opens the folder in Finder
          void shell.openPath(entry.fullPath);
        } else {
          // Reveals the file in Finder (highlights it)
          shell.showItemInFolder(entry.fullPath);
        }
      });

      // Size for files
      if (!entry.isDir) {
        row.createSpan({
          cls: "fsquery-size",
          text: formatSize(entry.size),
        });
      }
    }

    if (truncated) {
      parent.createDiv({
        cls: "fsquery-truncated",
        text: `Results capped at ${options.maxResults} per folder. Add \`limit: N\` to increase.`,
      });
    }
  }

  renderSingleFile(container: HTMLElement, filePath: string) {
    const stat = fs.statSync(filePath);
    const name = nodePath.basename(filePath);

    const header = container.createDiv({ cls: "fsquery-header" });

    const pathSpan = header.createDiv({ cls: "fsquery-path" });
    pathSpan.createSpan({ cls: "fsquery-path-icon", text: getFileIcon(name) + " " });
    const pathLink = pathSpan.createEl("a", {
      cls: "fsquery-path-link",
      text: filePath,
    });
    pathLink.addEventListener("click", (e) => {
      e.preventDefault();
      shell.showItemInFolder(filePath);
    });

    const meta = header.createDiv({ cls: "fsquery-meta" });
    meta.createSpan({ cls: "fsquery-count", text: formatSize(stat.size) });

    const list = container.createEl("ul", { cls: "fsquery-list" });
    const item = list.createEl("li", { cls: "fsquery-item fsquery-item--file" });
    const row = item.createDiv({ cls: "fsquery-row" });
    row.createSpan({ cls: "fsquery-toggle fsquery-toggle--spacer" });

    const link = row.createEl("a", { cls: "fsquery-link" });
    link.createSpan({ cls: "fsquery-icon", text: getFileIcon(name) });
    link.createSpan({ cls: "fsquery-name", text: name });
    link.addEventListener("click", (e) => {
      e.preventDefault();
      shell.showItemInFolder(filePath);
    });

    row.createSpan({ cls: "fsquery-size", text: formatSize(stat.size) });
  }

  // ─── Inline mentions ─────────────────────────────────────────────────────────
  // Turns a bare path typed inline (e.g. `~/Documents/Projeto/file.pdf`) into a
  // clickable mention, as long as it actually exists on disk.

  processInlineMentions(el: HTMLElement) {
    const codeSpans = el.querySelectorAll("code");

    codeSpans.forEach((code) => {
      if (code.parentElement?.tagName === "PRE") return; // skip fenced code blocks

      const raw = (code.textContent ?? "").trim();
      if (!INLINE_PATH_RE.test(raw)) return;

      const expandedPath = expandPath(raw);

      let stat: fs.Stats;
      try {
        stat = fs.statSync(expandedPath);
      } catch {
        return; // doesn't exist — leave it as plain code
      }

      const isDir = stat.isDirectory();
      const name = nodePath.basename(expandedPath) || expandedPath;

      const mention = createSpan({ cls: "fsquery-mention", attr: { title: expandedPath } });
      mention.createSpan({
        cls: "fsquery-mention-icon",
        text: isDir ? "📁" : getFileIcon(name),
      });
      mention.createSpan({ cls: "fsquery-mention-name", text: name });

      mention.addEventListener("click", (e) => {
        e.preventDefault();
        if (isDir) {
          void shell.openPath(expandedPath);
        } else {
          shell.showItemInFolder(expandedPath);
        }
      });

      code.replaceWith(mention);
    });
  }

  // ─── Settings ────────────────────────────────────────────────────────────────

  async loadSettings() {
    const saved = (await this.loadData()) as Partial<FsQuerySettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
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

// ─── Live Preview mentions (CodeMirror 6) ─────────────────────────────────────
// Mirrors processInlineMentions() for the editor: replaces `~/path` /
// `/path` spans with the same mention chip while the cursor isn't touching them.

const MENTION_SPAN_RE = /`((?:~\/|\/)[^`\n]*)`/g;
const FENCE_MARKER_RE = /^(`{3,}|~{3,})/;

class FsMentionWidget extends WidgetType {
  constructor(
    private readonly expandedPath: string,
    private readonly isDir: boolean,
    private readonly name: string
  ) {
    super();
  }

  toDOM() {
    const mention = createSpan({ cls: "fsquery-mention", attr: { title: this.expandedPath } });
    mention.createSpan({
      cls: "fsquery-mention-icon",
      text: this.isDir ? "📁" : getFileIcon(this.name),
    });
    mention.createSpan({ cls: "fsquery-mention-name", text: this.name });
    mention.addEventListener("click", (e) => {
      e.preventDefault();
      if (this.isDir) {
        void shell.openPath(this.expandedPath);
      } else {
        shell.showItemInFolder(this.expandedPath);
      }
    });
    return mention;
  }
}

// Fenced code blocks (```…``` / ~~~…~~~) are excluded, same as skipping `<pre> code`
// in processInlineMentions().
function computeFenceRanges(doc: EditorView["state"]["doc"]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let fenceStart = -1;

  for (let i = 1; i <= doc.lines; i++) {
    const line = doc.line(i);
    if (FENCE_MARKER_RE.test(line.text.trim())) {
      if (fenceStart === -1) {
        fenceStart = line.from;
      } else {
        ranges.push([fenceStart, line.to]);
        fenceStart = -1;
      }
    }
  }
  if (fenceStart !== -1) ranges.push([fenceStart, doc.length]);

  return ranges;
}

function buildMentionDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  const fenceRanges = computeFenceRanges(doc);
  const selection = view.state.selection;

  for (const { from, to } of view.visibleRanges) {
    const text = doc.sliceString(from, to);
    MENTION_SPAN_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = MENTION_SPAN_RE.exec(text))) {
      const start = from + match.index;
      const end = start + match[0].length;

      if (fenceRanges.some(([f, t]) => start >= f && start <= t)) continue;
      if (selection.ranges.some((r) => r.from <= end && r.to >= start)) continue;

      const raw = match[1];
      if (!INLINE_PATH_RE.test(raw)) continue;

      const expandedPath = expandPath(raw);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(expandedPath);
      } catch {
        continue; // doesn't exist — leave it as plain markdown
      }

      const isDir = stat.isDirectory();
      const name = nodePath.basename(expandedPath) || expandedPath;

      // Replace only the content between the backticks, not the backticks
      // themselves — Obsidian's own Live Preview hides those independently,
      // and overlapping the two decorations corrupts the widget's DOM.
      const contentStart = start + 1;
      const contentEnd = end - 1;

      builder.add(
        contentStart,
        contentEnd,
        Decoration.replace({ widget: new FsMentionWidget(expandedPath, isDir, name) })
      );
    }
  }

  return builder.finish();
}

const fsMentionViewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.decorations = buildMentionDecorations(view);
    }

    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || update.selectionSet) {
        this.decorations = buildMentionDecorations(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations }
);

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
      .setDesc("Default cap on the number of results shown per folder level.")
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

    new Setting(containerEl)
      .setName("Start collapsed")
      .setDesc("Render all folders collapsed by default unless overridden per block.")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.startCollapsed)
          .onChange(async (v) => {
            this.plugin.settings.startCollapsed = v;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Group folders before files")
      .setDesc("Keep folders together above files regardless of sort field, unless overridden per block.")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.groupByType)
          .onChange(async (v) => {
            this.plugin.settings.groupByType = v;
            await this.plugin.saveSettings();
          })
      );
  }
}
