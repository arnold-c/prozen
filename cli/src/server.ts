import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, posix, resolve, sep } from "node:path";
import type { ServerWebSocket } from "bun";
import {
  type ClientToServerMessage,
  type PreviewManifest,
  type RelayRevisionSummary,
  type ServerToClientMessage,
  type SessionCapabilities,
  checkComputationsUnchanged,
  getFilesMap,
  normalizeLineEndings,
  normalizePageRoute,
} from "@prozen/shared";
import { CrdtDocumentStore } from "./crdt-store.ts";
import { canonicalPath } from "./lockfile.ts";
import { loadBibCitations } from "./manifest.ts";
import { toPosixRel } from "./quarto.ts";
import { LocalVcsHistoryStore, detectLocalVcs } from "./vcs-history.ts";
import { ProjectWatcher } from "./watcher.ts";

export interface BundledAssets {
  clientJs: string;
  clientCss: string;
  katexCss: string;
  getKatexFont: (fontFile: string) => Uint8Array<ArrayBuffer> | null;
}

export interface ProjectPageRuntime {
  route: string;
  sourceFile: string;
  htmlContent: string;
  manifest: PreviewManifest;
}

export interface ResyncRequestOptions {
  page?: string;
  fullProject?: boolean;
}

export interface ResyncOutput {
  htmlContent: string;
  manifest: PreviewManifest;
  watchedFiles: string[];
  watchedQmdFiles: string[];
  watchedBibFiles: string[];
  cacheDir?: string | null;
  siteDir?: string | null;
  serveRoot?: string;
  /** Optional multi-page project state after a full or partial resync */
  pages?: Record<string, ProjectPageRuntime>;
  defaultRoute?: string;
  /** When set, indicates only this single page was incrementally re-rendered */
  resyncedPage?: string;
}

export interface DevServerOptions {
  port: number;
  host?: string;
  htmlContent: string;
  manifest: PreviewManifest;
  watchedFiles: string[];
  watchedQmdFiles: string[];
  watchedBibFiles: string[];
  cacheDir?: string | null;
  /** Rendered output directory (`_site` / `_book` / cache `site/`) for multi-page Quarto projects */
  siteDir?: string | null;
  /** Multi-page route table keyed by normalized route (e.g. "index.html", "chapters/01.html") */
  pages?: Record<string, ProjectPageRuntime>;
  /** Default landing route for multi-page projects (defaults to "index.html") */
  defaultRoute?: string;
  /** Outermost safe root (e.g. git repo root) for serving `../../` relative assets */
  serveRoot?: string;
  /** Optional `.qmd` patches for files modified on disk since a cached Pass-1 render */
  initialPatches?: Array<{ file: string; content: string }>;
  assets: BundledAssets;
  onResync: (req?: ResyncRequestOptions) => Promise<ResyncOutput>;
  /** Optional real full Quarto render (writes real output HTML / runs --render-cmd) */
  onFullRender?: () => Promise<{ durationMs: number }>;
  enableWatcher?: boolean;
  /** Enable in-browser CRDT prose editing (default: true) */
  browserEdit?: boolean;
  /** Enable local jj/git-backed History & Branching endpoints when inside a repo (default: true) */
  enableVcsHistory?: boolean;
  /** Debounce (ms) for flushing browser CRDT edits to disk (default: 250) */
  diskWriteDebounceMs?: number;
  onLog?: (msg: string) => void;
}

interface WsData {
  id: number;
  role: "browser" | "editor" | "unknown";
  editorName?: string;
  crdt: boolean;
  pageRoute?: string;
}

interface SsePeer {
  id: number;
  pageRoute?: string;
  sendEvent: (event: string, data: string) => void;
  close: () => void;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".map": "application/json",
  ".wasm": "application/wasm",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
};

function mimeFor(filePath: string): string {
  return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export interface InjectClientOptions {
  /** Normalized site route for multi-page projects (e.g. "chapters/01-intro.html") */
  pageRoute?: string;
  /** Project root directory for multi-page sites so in-site `../` links stay site-relative */
  projectDir?: string;
}

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Rewrite `../` parent-relative `src`/`href` URLs (e.g. `../../pipelines/plot.png`,
 * `../paper/paper.css`) into `/__prozen/repo/<path-from-serveRoot>` so Chrome does not
 * clamp `../` away when viewing the document at `/`.
 *
 * In multi-page project mode (`pageRoute` + `projectDir`), `../` links that stay inside
 * `projectDir` (such as `../site_libs/quarto.js` or `../index.html` from `chapters/01.html`)
 * are preserved intact so the browser resolves them natively against the site root.
 */
export function rewriteParentRelativeUrls(
  html: string,
  docDir: string,
  serveRoot: string,
  options?: InjectClientOptions,
): string {
  const rootAbs = resolve(serveRoot);
  const projectAbs = options?.projectDir ? resolve(options.projectDir) : null;
  const routeDir = options?.pageRoute ? posix.dirname(options.pageRoute) : null;
  const isInside = (base: string, p: string) => p === base || p.startsWith(base + sep);

  return html.replace(
    /(\b(?:src|href|poster|data-src)\s*=\s*)(["'])(\.\.\/[^"']*)\2/gi,
    (full, prefix: string, quote: string, rawUrl: string) => {
      const splitIdx = rawUrl.search(/[?#]/);
      const pathPart = splitIdx === -1 ? rawUrl : rawUrl.slice(0, splitIdx);
      const suffix = splitIdx === -1 ? "" : rawUrl.slice(splitIdx);

      let decoded: string;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        decoded = pathPart;
      }

      // If in a nested project page, check whether the relative URL stays within the site root
      if (projectAbs && routeDir && routeDir !== ".") {
        const siteResolved = posix.normalize(posix.join(routeDir, decoded));
        if (!siteResolved.startsWith("../") && siteResolved !== "..") {
          return full;
        }
      }

      const abs = resolve(docDir, decoded);
      if (!isInside(rootAbs, abs)) {
        return full;
      }
      if (projectAbs && isInside(projectAbs, abs)) {
        return full;
      }
      const rel = toPosixRel(rootAbs, abs);
      return `${prefix}${quote}/__prozen/repo/${encodeURI(rel)}${suffix}${quote}`;
    },
  );
}

/**
 * Inject Prozen client script + CSS (and KaTeX stylesheet if not already present)
 * right before `</body>`, plus optional `<meta name="prozen-page">` for multi-page projects.
 */
export function injectClientRuntime(
  html: string,
  docDir?: string,
  serveRoot?: string,
  options?: InjectClientOptions,
): string {
  const rewritten =
    docDir && serveRoot ? rewriteParentRelativeUrls(html, docDir, serveRoot, options) : html;
  const needsKatexCss = !/katex(?:\.min)?\.css/i.test(rewritten);
  const tags = [
    needsKatexCss ? `<link rel="stylesheet" href="/__prozen/katex/katex.min.css" />` : "",
    `<link rel="stylesheet" href="/__prozen/client.css" />`,
    `<script src="/__prozen/client.js" defer></script>`,
  ]
    .filter(Boolean)
    .join("\n");

  let out = rewritten;
  if (options?.pageRoute) {
    const pageMeta = `<meta name="prozen-page" content="${escapeAttr(options.pageRoute)}" />`;
    const headIdx = out.indexOf("</head>");
    if (headIdx !== -1) {
      out = out.slice(0, headIdx) + "\n" + pageMeta + "\n" + out.slice(headIdx);
    } else {
      out = pageMeta + "\n" + out;
    }
  }

  const closeBodyIdx = out.lastIndexOf("</body>");
  if (closeBodyIdx !== -1) {
    return out.slice(0, closeBodyIdx) + "\n" + tags + "\n" + out.slice(closeBodyIdx);
  }
  return out + "\n" + tags + "\n";
}

export class ProzenServer {
  private server: ReturnType<typeof Bun.serve<WsData>>;
  private watcher: ProjectWatcher | null = null;
  private crdt: CrdtDocumentStore;
  private vcsHistory: LocalVcsHistoryStore | null = null;
  private browserEdit: boolean;
  private clients = new Set<ServerWebSocket<WsData>>();
  private ssePeers = new Map<number, SsePeer>();
  private nextClientId = 1;

  private htmlContent: string;
  private manifest: PreviewManifest;
  private pages: Map<string, ProjectPageRuntime> | null = null;
  private defaultRoute = "index.html";
  private cacheDir: string | null;
  private siteDir: string | null;
  private serveRoot: string;
  private initialPatches = new Map<string, string>();
  private watchedQmdCanonical = new Map<string, string>(); // canonicalAbs -> relPosix
  private watchedQmdAbsPaths: string[] = [];
  private watchedBibFiles: string[];
  private assets: BundledAssets;
  private onResync: (req?: ResyncRequestOptions) => Promise<ResyncOutput>;
  private onFullRender?: () => Promise<{ durationMs: number }>;
  private onLog: (msg: string) => void;

  private syncing = false;
  private pendingResync: ResyncRequestOptions | null = null;
  private rendering = false;

  constructor(options: DevServerOptions) {
    this.htmlContent = options.htmlContent;
    this.manifest = options.manifest;
    this.cacheDir = options.cacheDir ?? null;
    this.siteDir = options.siteDir ?? null;
    this.serveRoot = resolve(options.serveRoot ?? options.manifest.projectDir);
    this.watchedBibFiles = options.watchedBibFiles;
    this.assets = options.assets;
    this.onResync = options.onResync;
    this.onFullRender = options.onFullRender;
    this.onLog = options.onLog ?? (() => {});
    this.browserEdit = options.browserEdit !== false;

    if (options.pages && Object.keys(options.pages).length > 0) {
      this.pages = new Map();
      for (const [rawRoute, entry] of Object.entries(options.pages)) {
        const route = normalizePageRoute(rawRoute);
        this.pages.set(route, { ...entry, route });
      }
      this.defaultRoute = options.defaultRoute
        ? normalizePageRoute(options.defaultRoute)
        : this.pages.has("index.html")
          ? "index.html"
          : Array.from(this.pages.keys())[0]!;
    }

    for (const p of options.initialPatches ?? []) {
      this.initialPatches.set(p.file, p.content);
    }

    this.rebuildWatchedQmdMap(options.watchedQmdFiles);

    this.crdt = new CrdtDocumentStore({
      docDir: this.keyBaseDir,
      allowBrowserWrite: this.browserEdit,
      diskWriteDebounceMs: options.diskWriteDebounceMs,
      onBeforeDiskWrite: (absPath, _relFile, content) => {
        this.watcher?.recordExternalContent(absPath, content);
      },
      onBroadcastBinary: (frame, excludeSender) => {
        this.broadcastBinaryToCrdtBrowsers(frame, excludeSender);
      },
      onFileMutatedByBrowser: (relFile, content) => {
        this.initialPatches.set(relFile, content);
        // Keep any legacy non-CRDT browser tabs in sync as well
        this.broadcastToBrowsers(
          {
            type: "patch_file",
            file: relFile,
            content,
            source: "editor",
          },
          (ws) => !ws.data.crdt,
          false,
        );
      },
      onLog: this.onLog,
    });
    this.crdt.loadWatchedFiles(this.keyBaseDir, options.watchedQmdFiles, false);

    if (options.enableVcsHistory !== false) {
      const detected = detectLocalVcs(this.keyBaseDir);
      if (detected) {
        this.vcsHistory = new LocalVcsHistoryStore({
          vcs: detected.kind,
          repoRoot: detected.repoRoot,
          baseDir: this.keyBaseDir,
          rootFile: this.manifest.rootFile,
          getWatchedFiles: () => this.getWatchedQmdRefs(),
          getLiveFiles: () => this.getLiveCrdtFiles(),
        });
      }
    }

    if (options.enableWatcher !== false) {
      this.watcher = new ProjectWatcher({
        onQmdChange: (absPath, content) => {
          const rel = this.resolveToRelFile(absPath);
          if (!rel) return;
          this.initialPatches.set(rel, content);
          this.crdt.applyExternalContent(rel, content, "disk");
          this.broadcastToBrowsers(
            {
              type: "patch_file",
              file: rel,
              content,
              source: "watcher",
            },
            (ws) => !ws.data.crdt,
            false,
          );
        },
        onCssChange: (absPath) => {
          const rel = toPosixRel(this.manifest.docDir, absPath);
          this.broadcastToBrowsers({ type: "css_reload", file: rel });
        },
        onBibChange: () => {
          const bibCites = loadBibCitations(this.watchedBibFiles);
          const mergeCites = (target: PreviewManifest) => {
            for (const [k, v] of Object.entries(bibCites)) {
              const existing = target.citations[k];
              if (!existing || existing.fromBibOnly) {
                target.citations[k] = v;
              }
            }
          };
          mergeCites(this.manifest);
          if (this.pages) {
            for (const page of this.pages.values()) {
              mergeCites(page.manifest);
            }
          }
          this.broadcastToBrowsers({
            type: "citations_update",
            citations: this.manifest.citations,
          });
        },
        onConfigChange: (absPath) => {
          const rel = toPosixRel(this.keyBaseDir, absPath);
          this.manifest.configDirty = true;
          if (this.pages) {
            for (const page of this.pages.values()) {
              page.manifest.configDirty = true;
            }
          }
          this.broadcastToBrowsers({
            type: "project_config_changed",
            file: rel,
          });
        },
      });
      this.watcher.setWatchedFiles(options.watchedFiles);
    }

    const self = this;
    this.server = Bun.serve<WsData>({
      hostname: options.host ?? "127.0.0.1",
      port: options.port,
      fetch(req, server) {
        return self.handleHttp(req, server);
      },
      websocket: {
        open(ws) {
          self.clients.add(ws);
        },
        message(ws, rawMessage) {
          self.handleWsMessage(ws, rawMessage);
        },
        close(ws) {
          const wasEditor = ws.data.role === "editor";
          self.clients.delete(ws);
          self.crdt.handleClientDisconnect(ws);
          if (wasEditor) {
            self.broadcastToBrowsers({
              type: "editor_status",
              editors: self.getConnectedEditors(),
            });
          }
        },
      },
    });
  }

  public get port(): number {
    return this.server.port ?? 0;
  }

  public get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  public get currentManifest(): PreviewManifest {
    return this.manifest;
  }

  public get crdtStore(): CrdtDocumentStore {
    return this.crdt;
  }

  public get localVcs(): "jj" | "git" | null {
    return this.vcsHistory?.vcs ?? null;
  }

  public flushPendingWrites(): void {
    this.crdt.flushPendingWrites();
  }

  public get isMultiPageProject(): boolean {
    return this.pages !== null && this.pages.size > 0;
  }

  private get keyBaseDir(): string {
    return this.isMultiPageProject ? this.manifest.projectDir : this.manifest.docDir;
  }

  private resolvePageEntry(rawRoute?: string): ProjectPageRuntime | null {
    if (!this.pages || this.pages.size === 0) return null;
    if (!rawRoute) {
      return this.pages.get(this.defaultRoute) ?? Array.from(this.pages.values())[0] ?? null;
    }
    const norm = normalizePageRoute(rawRoute);
    const direct = this.pages.get(norm);
    if (direct) return direct;
    // Handle clean URL without trailing slash (e.g. "/posts/first" -> "posts/first/index.html")
    const dirIndex = this.pages.get(`${norm}/index.html`);
    if (dirIndex) return dirIndex;
    // Handle extensionless path (e.g. "/about" -> "about.html")
    if (!extname(norm)) {
      const withHtml = this.pages.get(`${norm}.html`);
      if (withHtml) return withHtml;
    }
    return null;
  }

  private manifestForPage(rawRoute?: string): PreviewManifest {
    const page = this.resolvePageEntry(rawRoute);
    return page ? page.manifest : this.manifest;
  }

  private findRouteForFile(relFile: string): string | null {
    if (!this.pages) return null;
    for (const page of this.pages.values()) {
      if (page.sourceFile === relFile) return page.route;
    }
    for (const page of this.pages.values()) {
      if (relFile in page.manifest.regions) return page.route;
    }
    return null;
  }

  private pageContainsFile(pageRoute: string | undefined, relFile: string): boolean {
    if (!this.isMultiPageProject) return true;
    const page = this.resolvePageEntry(pageRoute);
    if (!page) return false;
    return relFile in page.manifest.regions || page.sourceFile === relFile;
  }

  /**
   * Send `scroll_to` to browsers already viewing a page containing `relFile`, and
   * `navigate` to browsers currently viewing a different page in a multi-page project.
   */
  private syncEditorFocusToBrowsers(
    relFile: string,
    line: number,
    wsFilter?: (ws: ServerWebSocket<WsData>) => boolean,
  ): void {
    if (!this.isMultiPageProject) {
      this.broadcastToBrowsers({ type: "scroll_to", file: relFile, line }, wsFilter, true);
      return;
    }

    const targetRoute = this.findRouteForFile(relFile);
    for (const ws of this.clients) {
      if (ws.data.role !== "browser") continue;
      if (wsFilter && !wsFilter(ws)) continue;
      if (this.pageContainsFile(ws.data.pageRoute, relFile)) {
        this.sendJson(ws, { type: "scroll_to", file: relFile, line });
      } else if (targetRoute) {
        this.sendJson(ws, { type: "navigate", route: targetRoute, file: relFile, line });
      }
    }
    for (const peer of this.ssePeers.values()) {
      if (this.pageContainsFile(peer.pageRoute, relFile)) {
        peer.sendEvent(
          "json",
          JSON.stringify({ type: "scroll_to", file: relFile, line } satisfies ServerToClientMessage),
        );
      } else if (targetRoute) {
        peer.sendEvent(
          "json",
          JSON.stringify({
            type: "navigate",
            route: targetRoute,
            file: relFile,
            line,
          } satisfies ServerToClientMessage),
        );
      }
    }
  }

  private rebuildWatchedQmdMap(watchedQmdFiles: string[]): void {
    this.watchedQmdCanonical.clear();
    this.watchedQmdAbsPaths = watchedQmdFiles.map((p) => resolve(p));
    const baseDir = this.keyBaseDir;
    for (const abs of watchedQmdFiles) {
      const rel = toPosixRel(baseDir, abs);
      this.watchedQmdCanonical.set(canonicalPath(abs), rel);
      this.watchedQmdCanonical.set(resolve(abs), rel);
    }
  }

  private getWatchedQmdRefs(): Array<{ relFile: string; absPath: string }> {
    const baseDir = this.keyBaseDir;
    return this.watchedQmdAbsPaths.map((absPath) => ({
      relFile: toPosixRel(baseDir, absPath),
      absPath,
    }));
  }

  private getLiveCrdtFiles(): Record<string, string> {
    const out: Record<string, string> = {};
    const filesMap = getFilesMap(this.crdt.doc);
    for (const [relFile, yText] of filesMap.entries()) {
      out[relFile] = normalizeLineEndings(yText.toString());
    }
    return out;
  }

  private buildLocalConnectedMessage(pageRoute?: string): ServerToClientMessage {
    const base: ServerToClientMessage = {
      type: "connected",
      manifest: this.manifestForPage(pageRoute),
      syncing: this.syncing,
      rendering: this.rendering,
      editors: this.getConnectedEditors(),
      browserEdit: this.browserEdit,
      crdt: true,
      staleFiles: Array.from(this.initialPatches.keys()),
    };

    if (!this.vcsHistory) {
      return base;
    }

    try {
      const snap = this.vcsHistory.getSnapshot();
      const capabilities: SessionCapabilities = {
        canEdit: this.browserEdit,
        canComment: true,
        canResync: true,
        canFullRender: Boolean(this.onFullRender),
        canCheckpoint: this.browserEdit,
        canRollback: this.browserEdit,
        canBranch: this.browserEdit,
        canViewHistory: true,
        canViewAllBranches: true,
        allowedBranches: "all",
        commentLevel: "moderate",
        canResolveAnyComment: true,
        canDeleteAnyComment: true,
      };
      return {
        ...base,
        mode: "local",
        branchId: snap.activeBranchId,
        branches: snap.payload.branches,
        capabilities,
      };
    } catch (err) {
      this.onLog(
        `Local VCS history snapshot warning: ${err instanceof Error ? err.message : String(err)}`,
      );
      return base;
    }
  }

  private syncWatchedFilesAfterVcsChange(prevFiles: Record<string, string>): {
    resyncTriggered: boolean;
  } {
    let computationsChanged = false;
    const allowBareR = Boolean(this.manifest.knitrInlineR);

    for (const ref of this.getWatchedQmdRefs()) {
      if (!existsSync(ref.absPath)) continue;
      let nextContent = "";
      try {
        nextContent = readFileSync(ref.absPath, "utf8");
      } catch {
        continue;
      }
      const prevContent = prevFiles[ref.relFile];
      if (prevContent !== undefined) {
        const compCheck = checkComputationsUnchanged(prevContent, nextContent, allowBareR);
        if (!compCheck.ok) {
          computationsChanged = true;
        }
      }
      this.watcher?.recordExternalContent(ref.absPath, nextContent);
      this.initialPatches.set(ref.relFile, nextContent);
      this.crdt.applyExternalContent(ref.relFile, nextContent, "disk");
      this.broadcastToBrowsers(
        {
          type: "patch_file",
          file: ref.relFile,
          content: nextContent,
          source: "watcher",
        },
        (ws) => !ws.data.crdt,
        false,
      );
    }

    if (computationsChanged) {
      void this.triggerResync();
    }
    return { resyncTriggered: computationsChanged };
  }

  private broadcastLocalHistoryUpdated(latestRevision?: RelayRevisionSummary): void {
    if (!this.vcsHistory) return;
    try {
      const snap = this.vcsHistory.getSnapshot();
      this.broadcastToBrowsers({
        type: "history_updated",
        branches: snap.payload.branches,
        ...(latestRevision ? { latestRevision } : {}),
      });
    } catch {
      // Best-effort notification
    }
  }

  private resolveToRelFile(inputPath: string): string | null {
    // Direct relative match against manifest regions or known pages
    const normInput = inputPath.replace(/\\/g, "/");
    if (normInput in this.manifest.regions) {
      return normInput;
    }
    if (this.pages) {
      for (const page of this.pages.values()) {
        if (normInput in page.manifest.regions) return normInput;
      }
    }

    const baseDir = this.keyBaseDir;
    // Try canonical/resolved path lookup
    const abs = resolve(baseDir, inputPath);
    const hit = this.watchedQmdCanonical.get(abs) ?? this.watchedQmdCanonical.get(canonicalPath(abs));
    if (hit) return hit;

    // Fallback relative to keyBaseDir
    const rel = toPosixRel(baseDir, abs);
    if (rel in this.manifest.regions) return rel;
    if (this.pages) {
      for (const page of this.pages.values()) {
        if (rel in page.manifest.regions) return rel;
      }
    }
    return null;
  }

  private getConnectedEditors(): string[] {
    const names = new Set<string>();
    for (const ws of this.clients) {
      if (ws.data.role === "editor") {
        names.add(ws.data.editorName || "editor");
      }
    }
    return Array.from(names);
  }

  private getConnectedBrowsersCount(): number {
    let count = this.ssePeers.size;
    for (const ws of this.clients) {
      if (ws.data.role === "browser") count++;
    }
    return count;
  }

  private sendJson(ws: ServerWebSocket<WsData>, msg: ServerToClientMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Socket closed
    }
  }

  private sendBinary(ws: ServerWebSocket<WsData>, frame: Uint8Array): void {
    try {
      ws.send(frame);
    } catch {
      // Socket closed
    }
  }

  private broadcastBinaryToCrdtBrowsers(
    frame: Uint8Array,
    exclude?: unknown,
  ): void {
    for (const ws of this.clients) {
      if (ws.data.role === "browser" && ws.data.crdt && ws !== exclude) {
        try {
          ws.send(frame);
        } catch {
          // Ignore broken sockets
        }
      }
    }
    if (this.ssePeers.size > 0) {
      const b64 = bytesToBase64(frame);
      for (const peer of this.ssePeers.values()) {
        if (peer !== exclude) {
          peer.sendEvent("bin", b64);
        }
      }
    }
  }

  private broadcastToBrowsers(
    msg: ServerToClientMessage,
    filter?: (ws: ServerWebSocket<WsData>) => boolean,
    includeSse = true,
  ): void {
    const payload = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (ws.data.role === "browser" && (!filter || filter(ws))) {
        try {
          ws.send(payload);
        } catch {
          // Ignore broken sockets
        }
      }
    }
    if (includeSse && this.ssePeers.size > 0) {
      for (const peer of this.ssePeers.values()) {
        peer.sendEvent("json", payload);
      }
    }
  }

  private handleWsMessage(ws: ServerWebSocket<WsData>, rawMessage: string | Buffer): void {
    // Binary frames carry Yjs CRDT sync & awareness updates
    if (typeof rawMessage !== "string") {
      const bytes =
        rawMessage instanceof Uint8Array
          ? new Uint8Array(rawMessage.buffer, rawMessage.byteOffset, rawMessage.byteLength)
          : new Uint8Array(rawMessage);
      this.crdt.handleBinaryMessage(ws, bytes, (frame) => this.sendBinary(ws, frame));
      return;
    }

    let msg: ClientToServerMessage;
    try {
      msg = JSON.parse(rawMessage) as ClientToServerMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case "hello": {
        ws.data.role = msg.role;
        ws.data.editorName = msg.editor;
        ws.data.crdt = msg.role === "browser" && Boolean(msg.crdt);
        if (msg.page) {
          ws.data.pageRoute = normalizePageRoute(msg.page);
        }
        if (msg.role === "browser") {
          this.sendJson(ws, this.buildLocalConnectedMessage(ws.data.pageRoute));
          if (ws.data.crdt) {
            this.crdt.handleClientConnect(ws, (frame) => this.sendBinary(ws, frame));
          } else {
            for (const [file, content] of this.initialPatches.entries()) {
              this.sendJson(ws, {
                type: "patch_file",
                file,
                content,
                source: "watcher",
              });
            }
          }
        } else if (msg.role === "editor") {
          this.broadcastToBrowsers({
            type: "editor_status",
            editors: this.getConnectedEditors(),
          });
        }
        break;
      }
      case "buffer_update": {
        this.handleBufferUpdate(msg.file, msg.content, msg.cursorLine);
        break;
      }
      case "cursor_move": {
        const rel = this.resolveToRelFile(msg.file);
        if (rel) {
          this.syncEditorFocusToBrowsers(rel, msg.line);
        }
        break;
      }
      case "resync_request": {
        void this.triggerResync({
          page: msg.page ?? ws.data.pageRoute,
          fullProject: msg.fullProject,
        });
        break;
      }
      case "render_request": {
        void this.triggerFullRender();
        break;
      }
    }
  }

  private handleBufferUpdate(file: string, content: string, cursorLine?: number): boolean {
    const rel = this.resolveToRelFile(file);
    if (!rel) return false;

    const abs = resolve(this.keyBaseDir, rel);
    this.watcher?.recordExternalContent(abs, content);
    this.initialPatches.set(rel, content);
    this.crdt.applyExternalContent(rel, content, "editor");

    // Legacy non-CRDT browsers receive full patch_file
    this.broadcastToBrowsers(
      {
        type: "patch_file",
        file: rel,
        content,
        cursorLine,
        source: "editor",
      },
      (ws) => !ws.data.crdt,
      false,
    );

    // CRDT browsers already received the minimal Yjs diff; still forward cursor scroll / cross-page navigation
    if (typeof cursorLine === "number") {
      this.syncEditorFocusToBrowsers(rel, cursorLine, (ws) => ws.data.crdt);
    }
    return true;
  }

  /**
   * Single-flight real full Quarto render (writes the document's actual final output).
   */
  public async triggerFullRender(): Promise<void> {
    if (!this.onFullRender) {
      this.broadcastToBrowsers({
        type: "render_error",
        message: "Full render is not configured for this server.",
      });
      return;
    }
    if (this.rendering) {
      return;
    }

    this.crdt.flushPendingWrites();
    this.rendering = true;
    this.broadcastToBrowsers({ type: "render_started" });

    try {
      const { durationMs } = await this.onFullRender();
      this.broadcastToBrowsers({ type: "render_complete", durationMs });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onLog(`Full render error: ${message}`);
      this.broadcastToBrowsers({ type: "render_error", message });
    } finally {
      this.rendering = false;
    }
  }

  /**
   * Single-flight coalesced Pass-1 resync. Never blocks live typing.
   */
  public async triggerResync(req?: ResyncRequestOptions): Promise<void> {
    if (this.syncing) {
      if (!this.pendingResync || req?.fullProject) {
        this.pendingResync = req ?? {};
      }
      return;
    }

    this.crdt.flushPendingWrites();
    this.syncing = true;
    this.pendingResync = null;
    this.broadcastToBrowsers({ type: "sync_started" });

    try {
      const out = await this.onResync(req);
      this.htmlContent = out.htmlContent;
      this.manifest = out.manifest;
      this.cacheDir = out.cacheDir ?? this.cacheDir;
      if (out.siteDir !== undefined) this.siteDir = out.siteDir;
      if (out.serveRoot) this.serveRoot = resolve(out.serveRoot);
      if (out.pages && Object.keys(out.pages).length > 0) {
        this.pages = new Map();
        for (const [rawRoute, entry] of Object.entries(out.pages)) {
          const route = normalizePageRoute(rawRoute);
          this.pages.set(route, { ...entry, route });
        }
        if (out.defaultRoute) {
          this.defaultRoute = normalizePageRoute(out.defaultRoute);
        }
      }
      this.watchedBibFiles = out.watchedBibFiles;
      if (out.resyncedPage) {
        const resyncedEntry = this.pages?.get(normalizePageRoute(out.resyncedPage));
        if (resyncedEntry) {
          for (const rel of Object.keys(resyncedEntry.manifest.regions)) {
            this.initialPatches.delete(rel);
          }
        }
      } else {
        this.initialPatches.clear();
        this.manifest.configDirty = false;
        if (this.pages) {
          for (const page of this.pages.values()) {
            page.manifest.configDirty = false;
          }
        }
      }
      this.rebuildWatchedQmdMap(out.watchedQmdFiles);
      this.crdt.loadWatchedFiles(this.keyBaseDir, out.watchedQmdFiles, true);
      this.watcher?.setWatchedFiles(out.watchedFiles);

      // Deliver page-specific sync_complete manifest to each connected browser
      for (const ws of this.clients) {
        if (ws.data.role !== "browser") continue;
        this.sendJson(ws, {
          type: "sync_complete",
          manifest: this.manifestForPage(ws.data.pageRoute),
          page: out.resyncedPage,
        });
      }
      for (const peer of this.ssePeers.values()) {
        peer.sendEvent(
          "json",
          JSON.stringify({
            type: "sync_complete",
            manifest: this.manifestForPage(peer.pageRoute),
            page: out.resyncedPage,
          } satisfies ServerToClientMessage),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onLog(`Resync error: ${message}`);
      this.broadcastToBrowsers({ type: "sync_error", message });
    } finally {
      this.syncing = false;
      if (this.pendingResync) {
        const nextReq = this.pendingResync;
        this.pendingResync = null;
        void this.triggerResync(nextReq);
      }
    }
  }

  private async handleHttp(
    req: Request,
    server: ReturnType<typeof Bun.serve<WsData>>,
  ): Promise<Response | undefined> {
    const url = new URL(req.url);
    const pathname = decodeURIComponent(url.pathname);

    // WebSocket upgrade
    if (pathname === "/__prozen/ws") {
      const pageParam = url.searchParams.get("page") ?? undefined;
      const upgraded = server.upgrade(req, {
        data: {
          id: this.nextClientId++,
          role: "unknown",
          crdt: false,
          pageRoute: pageParam ? normalizePageRoute(pageParam) : undefined,
        },
      });
      if (upgraded) return undefined;
      this.onLog(
        `WebSocket upgrade rejected (upgrade=${req.headers.get("upgrade") ?? "none"}, connection=${req.headers.get("connection") ?? "none"}) — client will fall back to SSE`,
      );
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    // HTTP/2-safe Server-Sent Events fallback for proxies that cannot upgrade WebSockets (e.g. Tailscale Serve HTTP/2 RFC 8441)
    if (pathname === "/__prozen/events" && req.method === "GET") {
      server.timeout(req, 0);
      const peerId = this.nextClientId++;
      const pageParam = url.searchParams.get("page") ?? undefined;
      const ssePageRoute = pageParam ? normalizePageRoute(pageParam) : undefined;
      const textEncoder = new TextEncoder();
      let closed = false;
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
      let peerRef: SsePeer | null = null;

      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          const cleanup = () => {
            if (closed) return;
            closed = true;
            if (keepaliveTimer) {
              clearInterval(keepaliveTimer);
              keepaliveTimer = null;
            }
            this.ssePeers.delete(peerId);
            if (peerRef) {
              this.crdt.handleClientDisconnect(peerRef);
            }
            try {
              controller.close();
            } catch {
              // Already closed
            }
          };

          const sendRaw = (chunk: string) => {
            if (closed) return;
            try {
              controller.enqueue(textEncoder.encode(chunk));
            } catch {
              cleanup();
            }
          };

          const peer: SsePeer = {
            id: peerId,
            pageRoute: ssePageRoute,
            sendEvent: (event, data) => {
              sendRaw(`event: ${event}\ndata: ${data}\n\n`);
            },
            close: cleanup,
          };
          peerRef = peer;
          this.ssePeers.set(peerId, peer);

          req.signal.addEventListener("abort", cleanup, { once: true });

          keepaliveTimer = setInterval(() => {
            sendRaw(": keepalive\n\n");
          }, 25_000);

          // 1. Deliver session client ID for POST /__prozen/sync replies
          peer.sendEvent("session", JSON.stringify({ clientId: peerId }));

          // 2. Deliver initial `connected` payload (matching WS hello handshake)
          const connectedMsg = this.buildLocalConnectedMessage(ssePageRoute);
          peer.sendEvent("json", JSON.stringify(connectedMsg));

          // 3. Initiate Yjs CRDT + Awareness sync over SSE
          this.crdt.handleClientConnect(peer, (frame) => {
            peer.sendEvent("bin", bytesToBase64(frame));
          });
        },
        cancel: () => {
          peerRef?.close();
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
        },
      });
    }

    // Companion POST endpoint for SSE clients sending binary Yjs updates / awareness / JSON commands
    if (pathname === "/__prozen/sync" && req.method === "POST") {
      const idParam = url.searchParams.get("clientId");
      const peerId = idParam ? Number(idParam) : NaN;
      const peer = Number.isFinite(peerId) ? this.ssePeers.get(peerId) : undefined;
      if (!peer) {
        return Response.json({ error: "Unknown SSE client" }, { status: 410 });
      }

      const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("application/json")) {
        try {
          const msg = (await req.json()) as ClientToServerMessage;
          if (msg.type === "resync_request") {
            void this.triggerResync({
              page: msg.page ?? peer.pageRoute,
              fullProject: msg.fullProject,
            });
          } else if (msg.type === "render_request") {
            void this.triggerFullRender();
          }
          return Response.json({ ok: true });
        } catch {
          return Response.json({ error: "Invalid JSON" }, { status: 400 });
        }
      }

      const buf = await req.arrayBuffer();
      const bytes = new Uint8Array(buf);
      this.crdt.handleBinaryMessage(peer, bytes, (frame) => {
        peer.sendEvent("bin", bytesToBase64(frame));
      });
      return new Response(null, { status: 204 });
    }

    // Local VCS-backed History & Branching endpoints (matching Relay wire contracts)
    if (pathname === "/__prozen/history" && req.method === "GET") {
      if (!this.vcsHistory) {
        return Response.json(
          { error: "Local VCS history is unavailable (document is not inside a jj or git repository)" },
          { status: 404 },
        );
      }
      try {
        return Response.json(this.vcsHistory.getHistory(), {
          headers: { "Cache-Control": "no-store" },
        });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : String(err) },
          { status: 500 },
        );
      }
    }

    const revDetailMatch = pathname.match(/^\/__prozen\/revisions\/([^/]+)$/);
    if (revDetailMatch && req.method === "GET") {
      if (!this.vcsHistory) {
        return Response.json(
          { error: "Local VCS history is unavailable (document is not inside a jj or git repository)" },
          { status: 404 },
        );
      }
      const revId = revDetailMatch[1]!;
      const compare = url.searchParams.get("compare") || undefined;
      try {
        const detail = this.vcsHistory.getRevisionDetail(revId, compare);
        if (!detail) return Response.json({ error: "Revision not found" }, { status: 404 });
        return Response.json(detail, { headers: { "Cache-Control": "no-store" } });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : String(err) },
          { status: 500 },
        );
      }
    }

    if (pathname === "/__prozen/checkpoints" && req.method === "POST") {
      if (!this.vcsHistory) {
        return Response.json(
          { error: "Local VCS history is unavailable (document is not inside a jj or git repository)" },
          { status: 404 },
        );
      }
      if (!this.browserEdit) {
        return Response.json({ error: "Server is running in read-only mode (--no-edit)" }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as { message?: string };
      try {
        this.crdt.flushPendingWrites();
        const res = this.vcsHistory.createCheckpoint({ message: body.message });
        if (res.revision) {
          this.broadcastLocalHistoryUpdated(res.revision);
        }
        return Response.json({ ok: true, ...res });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : String(err) },
          { status: 400 },
        );
      }
    }

    if (pathname === "/__prozen/rollback" && req.method === "POST") {
      if (!this.vcsHistory) {
        return Response.json(
          { error: "Local VCS history is unavailable (document is not inside a jj or git repository)" },
          { status: 404 },
        );
      }
      if (!this.browserEdit) {
        return Response.json({ error: "Server is running in read-only mode (--no-edit)" }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as {
        targetRevId?: string;
        message?: string;
      };
      if (!body.targetRevId) {
        return Response.json({ error: "Missing targetRevId" }, { status: 400 });
      }
      try {
        this.crdt.flushPendingWrites();
        const prevFiles = this.getLiveCrdtFiles();
        const res = this.vcsHistory.rollback({
          targetRevId: body.targetRevId,
          message: body.message,
        });
        const { resyncTriggered } = this.syncWatchedFilesAfterVcsChange(prevFiles);
        this.broadcastLocalHistoryUpdated(res.revision);
        return Response.json({ ok: true, ...res, resyncTriggered });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : String(err) },
          { status: 400 },
        );
      }
    }

    if (pathname === "/__prozen/branches" && req.method === "POST") {
      if (!this.vcsHistory) {
        return Response.json(
          { error: "Local VCS history is unavailable (document is not inside a jj or git repository)" },
          { status: 404 },
        );
      }
      if (!this.browserEdit) {
        return Response.json({ error: "Server is running in read-only mode (--no-edit)" }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as {
        name?: string;
        fromRevId?: string;
      };
      if (!body.name?.trim()) {
        return Response.json({ error: "Missing branch name" }, { status: 400 });
      }
      try {
        this.crdt.flushPendingWrites();
        const prevFiles = this.getLiveCrdtFiles();
        const res = this.vcsHistory.createBranch({
          name: body.name,
          fromRevId: body.fromRevId,
        });
        const { resyncTriggered } = this.syncWatchedFilesAfterVcsChange(prevFiles);
        this.broadcastLocalHistoryUpdated(res.revision ?? undefined);
        return Response.json({ ok: true, ...res, resyncTriggered }, { status: 201 });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : String(err) },
          { status: 400 },
        );
      }
    }

    if (pathname === "/__prozen/switch-branch" && req.method === "POST") {
      if (!this.vcsHistory) {
        return Response.json(
          { error: "Local VCS history is unavailable (document is not inside a jj or git repository)" },
          { status: 404 },
        );
      }
      if (!this.browserEdit) {
        return Response.json({ error: "Server is running in read-only mode (--no-edit)" }, { status: 403 });
      }
      const body = (await req.json().catch(() => ({}))) as { branchId?: string };
      if (!body.branchId?.trim()) {
        return Response.json({ error: "Missing branchId" }, { status: 400 });
      }
      try {
        this.crdt.flushPendingWrites();
        const prevFiles = this.getLiveCrdtFiles();
        const res = this.vcsHistory.switchBranch(body.branchId.trim());
        const { resyncTriggered } = this.syncWatchedFilesAfterVcsChange(prevFiles);
        this.broadcastLocalHistoryUpdated();
        return Response.json({ ok: true, ...res, resyncTriggered });
      } catch (err) {
        return Response.json(
          { error: err instanceof Error ? err.message : String(err) },
          { status: 400 },
        );
      }
    }

    // Internal Prozen assets & manifest
    if (pathname === "/__prozen/manifest.json") {
      const pageParam = url.searchParams.get("page") ?? undefined;
      return Response.json(this.manifestForPage(pageParam), {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (pathname === "/__prozen/client.js") {
      return new Response(this.assets.clientJs, {
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    if (pathname === "/__prozen/client.css") {
      return new Response(this.assets.clientCss, {
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    if (pathname === "/__prozen/katex/katex.min.css") {
      return new Response(this.assets.katexCss, {
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }
    if (pathname.startsWith("/__prozen/katex/fonts/")) {
      const fontName = pathname.slice("/__prozen/katex/fonts/".length);
      if (!fontName || fontName.includes("/") || fontName.includes("..")) {
        return new Response("Not found", { status: 404 });
      }
      const data = this.assets.getKatexFont(fontName);
      if (!data) return new Response("Font not found", { status: 404 });
      return new Response(data, {
        headers: {
          "Content-Type": mimeFor(fontName),
          "Cache-Control": "public, max-age=86400",
        },
      });
    }

    if (pathname.startsWith("/__prozen/repo/")) {
      const repoRel = pathname.slice("/__prozen/repo/".length);
      const isInside = (root: string, p: string) => p === root || p.startsWith(root + sep);
      const candidate = resolve(this.serveRoot, repoRel);
      if (!isInside(this.serveRoot, candidate)) {
        return new Response("Forbidden", { status: 403 });
      }
      if (!existsSync(candidate)) {
        return new Response("Not found", { status: 404 });
      }
      return new Response(Bun.file(candidate), {
        headers: {
          "Content-Type": mimeFor(candidate),
          "Cache-Control": "no-cache",
        },
      });
    }

    // Editor HTTP API endpoints
    if (pathname === "/api/health" && req.method === "GET") {
      return Response.json({
        status: "ok",
        syncing: this.syncing,
        rendering: this.rendering,
        rootFile: this.manifest.rootFile,
        port: this.port,
        watchedFiles: this.manifest.watchedFiles,
        connectedBrowsers: this.getConnectedBrowsersCount(),
        connectedEditors: this.getConnectedEditors(),
        browserEdit: this.browserEdit,
        crdt: true,
      });
    }

    if (pathname === "/api/buffer" && req.method === "POST") {
      try {
        const body = (await req.json()) as { file?: string; content?: string; cursorLine?: number };
        if (typeof body.file !== "string" || typeof body.content !== "string") {
          return Response.json({ error: "Missing file or content" }, { status: 400 });
        }
        const ok = this.handleBufferUpdate(body.file, body.content, body.cursorLine);
        return Response.json({ ok }, { status: ok ? 200 : 404 });
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
    }

    if (pathname === "/api/cursor" && req.method === "POST") {
      try {
        const body = (await req.json()) as { file?: string; line?: number };
        if (typeof body.file !== "string" || typeof body.line !== "number") {
          return Response.json({ error: "Missing file or line" }, { status: 400 });
        }
        const rel = this.resolveToRelFile(body.file);
        if (!rel) return Response.json({ ok: false }, { status: 404 });
        this.syncEditorFocusToBrowsers(rel, body.line);
        return Response.json({ ok: true });
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
    }

    if (pathname === "/api/resync" && req.method === "POST") {
      let resyncReq: ResyncRequestOptions | undefined;
      try {
        const ct = (req.headers.get("content-type") ?? "").toLowerCase();
        if (ct.includes("application/json")) {
          const body = (await req.json()) as { page?: string; fullProject?: boolean };
          resyncReq = {
            page: typeof body.page === "string" ? body.page : undefined,
            fullProject: typeof body.fullProject === "boolean" ? body.fullProject : undefined,
          };
        }
      } catch {
        // Empty or non-JSON body defaults to full resync
      }
      void this.triggerResync(resyncReq);
      return Response.json({ ok: true, syncing: true });
    }

    if (pathname === "/api/render" && req.method === "POST") {
      void this.triggerFullRender();
      return Response.json({ ok: true, rendering: true });
    }

    // Multi-page project HTML routes: inject runtime + <meta name="prozen-page"> per route
    if (this.isMultiPageProject) {
      const matchedPage =
        pathname === "/"
          ? this.resolvePageEntry(this.defaultRoute)
          : this.resolvePageEntry(pathname);
      if (matchedPage) {
        const pageDocDir = dirname(resolve(this.manifest.projectDir, matchedPage.sourceFile));
        return new Response(
          injectClientRuntime(matchedPage.htmlContent, pageDocDir, this.serveRoot, {
            pageRoute: matchedPage.route,
            projectDir: this.manifest.projectDir,
          }),
          {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          },
        );
      }
    } else {
      // Root HTML document with injected live runtime and rewritten `../` asset URLs.
      // Also intercept `/<rootBase>.html` (e.g. `/paper.html`) so visiting the rendered
      // HTML filename directly still loads the live Prozen session instead of a raw static file.
      const rootHtmlPath = `/${basename(this.manifest.rootFile, extname(this.manifest.rootFile))}.html`;
      if (pathname === "/" || pathname === "/index.html" || pathname === rootHtmlPath) {
        return new Response(
          injectClientRuntime(this.htmlContent, this.manifest.docDir, this.serveRoot),
          {
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          },
        );
      }
    }

    // Static assets: check siteDir (multi-page output), then relocated Pass-1 cacheDir,
    // then docDir, then projectDir, then serveRoot (e.g. git repo root), strictly bounded.
    const relPath = pathname.replace(/^\/+/, "");
    const projectRoot = resolve(this.manifest.projectDir);
    const isInside = (root: string, p: string) => p === root || p.startsWith(root + sep);

    const docCandidate = resolve(this.manifest.docDir, relPath);
    if (!isInside(this.serveRoot, docCandidate)) {
      return new Response("Forbidden", { status: 403 });
    }

    let resolvedAsset: string | null = null;
    if (this.siteDir) {
      const siteRoot = resolve(this.siteDir);
      const siteCandidate = resolve(siteRoot, relPath);
      if (isInside(siteRoot, siteCandidate) && existsSync(siteCandidate)) {
        resolvedAsset = siteCandidate;
      }
    }
    if (!resolvedAsset && this.cacheDir) {
      const cacheRoot = resolve(this.cacheDir);
      const cacheCandidate = resolve(cacheRoot, relPath);
      if (isInside(cacheRoot, cacheCandidate) && existsSync(cacheCandidate)) {
        resolvedAsset = cacheCandidate;
      }
    }
    if (!resolvedAsset && existsSync(docCandidate)) {
      resolvedAsset = docCandidate;
    }
    if (!resolvedAsset) {
      const projectCandidate = resolve(projectRoot, relPath);
      if (isInside(this.serveRoot, projectCandidate) && existsSync(projectCandidate)) {
        resolvedAsset = projectCandidate;
      }
    }
    if (!resolvedAsset) {
      const repoCandidate = resolve(this.serveRoot, relPath);
      if (isInside(this.serveRoot, repoCandidate) && existsSync(repoCandidate)) {
        resolvedAsset = repoCandidate;
      }
    }

    if (!resolvedAsset) {
      return new Response("Not found", { status: 404 });
    }

    const file = Bun.file(resolvedAsset);
    return new Response(file, {
      headers: {
        "Content-Type": mimeFor(resolvedAsset),
        "Cache-Control": "no-cache",
      },
    });
  }

  public close(): void {
    for (const peer of Array.from(this.ssePeers.values())) {
      peer.close();
    }
    this.ssePeers.clear();
    this.crdt.close();
    this.watcher?.close();
    this.server.stop(true);
  }
}
