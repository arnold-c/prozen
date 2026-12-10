import { existsSync } from "node:fs";
import { basename, extname, resolve, sep } from "node:path";
import type { ServerWebSocket } from "bun";
import {
  type ClientToServerMessage,
  type PreviewManifest,
  type ServerToClientMessage,
} from "@prozen/shared";
import { CrdtDocumentStore } from "./crdt-store.ts";
import { canonicalPath } from "./lockfile.ts";
import { loadBibCitations } from "./manifest.ts";
import { toPosixRel } from "./quarto.ts";
import { ProjectWatcher } from "./watcher.ts";

export interface BundledAssets {
  clientJs: string;
  clientCss: string;
  katexCss: string;
  getKatexFont: (fontFile: string) => Uint8Array<ArrayBuffer> | null;
}

export interface ResyncOutput {
  htmlContent: string;
  manifest: PreviewManifest;
  watchedFiles: string[];
  watchedQmdFiles: string[];
  watchedBibFiles: string[];
  cacheDir?: string | null;
  serveRoot?: string;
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
  /** Outermost safe root (e.g. git repo root) for serving `../../` relative assets */
  serveRoot?: string;
  /** Optional `.qmd` patches for files modified on disk since a cached Pass-1 render */
  initialPatches?: Array<{ file: string; content: string }>;
  assets: BundledAssets;
  onResync: () => Promise<ResyncOutput>;
  /** Optional real full Quarto render (writes real output HTML / runs --render-cmd) */
  onFullRender?: () => Promise<{ durationMs: number }>;
  enableWatcher?: boolean;
  /** Enable in-browser CRDT prose editing (default: true) */
  browserEdit?: boolean;
  /** Debounce (ms) for flushing browser CRDT edits to disk (default: 250) */
  diskWriteDebounceMs?: number;
  onLog?: (msg: string) => void;
}

interface WsData {
  id: number;
  role: "browser" | "editor" | "unknown";
  editorName?: string;
  crdt: boolean;
}

interface SsePeer {
  id: number;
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

/**
 * Rewrite `../` parent-relative `src`/`href` URLs (e.g. `../../pipelines/plot.png`,
 * `../paper/paper.css`) into `/__prozen/repo/<path-from-serveRoot>` so Chrome does not
 * clamp `../` away when viewing the document at `/`.
 */
export function rewriteParentRelativeUrls(
  html: string,
  docDir: string,
  serveRoot: string,
): string {
  const rootAbs = resolve(serveRoot);
  const isInsideRoot = (p: string) => p === rootAbs || p.startsWith(rootAbs + sep);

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

      const abs = resolve(docDir, decoded);
      if (!isInsideRoot(abs)) {
        return full;
      }
      const rel = toPosixRel(rootAbs, abs);
      return `${prefix}${quote}/__prozen/repo/${encodeURI(rel)}${suffix}${quote}`;
    },
  );
}

/**
 * Inject Prozen client script + CSS (and KaTeX stylesheet if not already present)
 * right before `</body>`.
 */
export function injectClientRuntime(
  html: string,
  docDir?: string,
  serveRoot?: string,
): string {
  const rewritten = docDir && serveRoot ? rewriteParentRelativeUrls(html, docDir, serveRoot) : html;
  const needsKatexCss = !/katex(?:\.min)?\.css/i.test(rewritten);
  const tags = [
    needsKatexCss ? `<link rel="stylesheet" href="/__prozen/katex/katex.min.css" />` : "",
    `<link rel="stylesheet" href="/__prozen/client.css" />`,
    `<script src="/__prozen/client.js" defer></script>`,
  ]
    .filter(Boolean)
    .join("\n");

  const closeBodyIdx = rewritten.lastIndexOf("</body>");
  if (closeBodyIdx !== -1) {
    return rewritten.slice(0, closeBodyIdx) + "\n" + tags + "\n" + rewritten.slice(closeBodyIdx);
  }
  return rewritten + "\n" + tags + "\n";
}

export class ProzenServer {
  private server: ReturnType<typeof Bun.serve<WsData>>;
  private watcher: ProjectWatcher | null = null;
  private crdt: CrdtDocumentStore;
  private browserEdit: boolean;
  private clients = new Set<ServerWebSocket<WsData>>();
  private ssePeers = new Map<number, SsePeer>();
  private nextClientId = 1;

  private htmlContent: string;
  private manifest: PreviewManifest;
  private cacheDir: string | null;
  private serveRoot: string;
  private initialPatches = new Map<string, string>();
  private watchedQmdCanonical = new Map<string, string>(); // canonicalAbs -> relPosix
  private watchedBibFiles: string[];
  private assets: BundledAssets;
  private onResync: () => Promise<ResyncOutput>;
  private onFullRender?: () => Promise<{ durationMs: number }>;
  private onLog: (msg: string) => void;

  private syncing = false;
  private pendingResync = false;
  private rendering = false;

  constructor(options: DevServerOptions) {
    this.htmlContent = options.htmlContent;
    this.manifest = options.manifest;
    this.cacheDir = options.cacheDir ?? null;
    this.serveRoot = resolve(options.serveRoot ?? options.manifest.projectDir);
    this.watchedBibFiles = options.watchedBibFiles;
    this.assets = options.assets;
    this.onResync = options.onResync;
    this.onFullRender = options.onFullRender;
    this.onLog = options.onLog ?? (() => {});
    this.browserEdit = options.browserEdit !== false;

    for (const p of options.initialPatches ?? []) {
      this.initialPatches.set(p.file, p.content);
    }

    this.rebuildWatchedQmdMap(options.watchedQmdFiles);

    this.crdt = new CrdtDocumentStore({
      docDir: this.manifest.docDir,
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
    this.crdt.loadWatchedFiles(this.manifest.docDir, options.watchedQmdFiles, false);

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
          // Merge without clobbering richer Pass-1 CSL hoverHtml
          for (const [k, v] of Object.entries(bibCites)) {
            const existing = this.manifest.citations[k];
            if (!existing || existing.fromBibOnly) {
              this.manifest.citations[k] = v;
            }
          }
          this.broadcastToBrowsers({
            type: "citations_update",
            citations: this.manifest.citations,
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

  public flushPendingWrites(): void {
    this.crdt.flushPendingWrites();
  }

  private rebuildWatchedQmdMap(watchedQmdFiles: string[]): void {
    this.watchedQmdCanonical.clear();
    for (const abs of watchedQmdFiles) {
      const rel = toPosixRel(this.manifest.docDir, abs);
      this.watchedQmdCanonical.set(canonicalPath(abs), rel);
      this.watchedQmdCanonical.set(resolve(abs), rel);
    }
  }

  private resolveToRelFile(inputPath: string): string | null {
    // Direct relative match against manifest regions
    const normInput = inputPath.replace(/\\/g, "/");
    if (normInput in this.manifest.regions) {
      return normInput;
    }

    // Try canonical/resolved path lookup
    const abs = resolve(this.manifest.docDir, inputPath);
    const hit = this.watchedQmdCanonical.get(abs) ?? this.watchedQmdCanonical.get(canonicalPath(abs));
    if (hit) return hit;

    // Fallback relative to docDir
    const rel = toPosixRel(this.manifest.docDir, abs);
    if (rel in this.manifest.regions) return rel;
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
        if (msg.role === "browser") {
          this.sendJson(ws, {
            type: "connected",
            manifest: this.manifest,
            syncing: this.syncing,
            rendering: this.rendering,
            editors: this.getConnectedEditors(),
            browserEdit: this.browserEdit,
            crdt: true,
            staleFiles: Array.from(this.initialPatches.keys()),
          });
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
          this.broadcastToBrowsers({ type: "scroll_to", file: rel, line: msg.line });
        }
        break;
      }
      case "resync_request": {
        void this.triggerResync();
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

    const abs = resolve(this.manifest.docDir, rel);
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

    // CRDT browsers already received the minimal Yjs diff; still forward cursor scroll sync
    if (typeof cursorLine === "number") {
      this.broadcastToBrowsers(
        { type: "scroll_to", file: rel, line: cursorLine },
        (ws) => ws.data.crdt,
        true,
      );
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
  public async triggerResync(): Promise<void> {
    if (this.syncing) {
      this.pendingResync = true;
      return;
    }

    this.crdt.flushPendingWrites();
    this.syncing = true;
    this.pendingResync = false;
    this.broadcastToBrowsers({ type: "sync_started" });

    try {
      const out = await this.onResync();
      this.htmlContent = out.htmlContent;
      this.manifest = out.manifest;
      this.cacheDir = out.cacheDir ?? null;
      if (out.serveRoot) this.serveRoot = resolve(out.serveRoot);
      this.watchedBibFiles = out.watchedBibFiles;
      this.initialPatches.clear();
      this.rebuildWatchedQmdMap(out.watchedQmdFiles);
      this.crdt.loadWatchedFiles(this.manifest.docDir, out.watchedQmdFiles, true);
      this.watcher?.setWatchedFiles(out.watchedFiles);
      this.broadcastToBrowsers({ type: "sync_complete", manifest: this.manifest });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.onLog(`Resync error: ${message}`);
      this.broadcastToBrowsers({ type: "sync_error", message });
    } finally {
      this.syncing = false;
      if (this.pendingResync) {
        this.pendingResync = false;
        void this.triggerResync();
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
      const upgraded = server.upgrade(req, {
        data: { id: this.nextClientId++, role: "unknown", crdt: false },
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
          const connectedMsg: ServerToClientMessage = {
            type: "connected",
            manifest: this.manifest,
            syncing: this.syncing,
            rendering: this.rendering,
            editors: this.getConnectedEditors(),
            browserEdit: this.browserEdit,
            crdt: true,
            staleFiles: Array.from(this.initialPatches.keys()),
          };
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
            void this.triggerResync();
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

    // Internal Prozen assets & manifest
    if (pathname === "/__prozen/manifest.json") {
      return Response.json(this.manifest, {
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
        this.broadcastToBrowsers({ type: "scroll_to", file: rel, line: body.line });
        return Response.json({ ok: true });
      } catch {
        return Response.json({ error: "Invalid JSON body" }, { status: 400 });
      }
    }

    if (pathname === "/api/resync" && req.method === "POST") {
      void this.triggerResync();
      return Response.json({ ok: true, syncing: true });
    }

    if (pathname === "/api/render" && req.method === "POST") {
      void this.triggerFullRender();
      return Response.json({ ok: true, rendering: true });
    }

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

    // Static assets: check relocated Pass-1 cacheDir first (for `--cache-loc tmp`),
    // then docDir, then projectDir, then serveRoot (e.g. git repo root), strictly bounded.
    const relPath = pathname.replace(/^\/+/, "");
    const projectRoot = resolve(this.manifest.projectDir);
    const isInside = (root: string, p: string) => p === root || p.startsWith(root + sep);

    const docCandidate = resolve(this.manifest.docDir, relPath);
    if (!isInside(this.serveRoot, docCandidate)) {
      return new Response("Forbidden", { status: 403 });
    }

    let resolvedAsset: string | null = null;
    if (this.cacheDir) {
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
