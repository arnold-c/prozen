import {
  type PreviewManifest,
  type ServerToClientMessage,
  MARKERS,
  makeRegionId,
  splitByIncludes,
} from "@prozen/shared";
import { createQuartoRenderer, renderQuartoChunk } from "./renderer.ts";
import { hydrateDocument, morphRegion, type HydratedState } from "./morph.ts";

const SCROLL_STORAGE_KEY = "prozen:savedScrollY";
const MANUAL_SCROLL_PAUSE_MS = 2500;

class ProzenClient {
  private md = createQuartoRenderer();
  private hydrated: HydratedState;
  private manifest: PreviewManifest | null = null;
  private ws: WebSocket | null = null;
  private reconnectDelayMs = 400;

  private connected = false;
  private syncing = false;
  private rendering = false;
  private renderNotice: string | null = null;
  private renderNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private editors: string[] = [];
  private scrollSyncEnabled = true;
  private unsyncedByFile = new Map<string, string[]>();

  private lastManualScrollAt = 0;
  private programmaticScroll = false;

  // UI elements
  private pillEl!: HTMLDivElement;
  private dotEl!: HTMLSpanElement;
  private statusTextEl!: HTMLSpanElement;
  private unsyncedEl!: HTMLSpanElement;
  private resyncBtn!: HTMLButtonElement;
  private renderBtn!: HTMLButtonElement;
  private scrollBtn!: HTMLButtonElement;
  private popoverEl!: HTMLDivElement;

  constructor() {
    this.hydrated = hydrateDocument(document);
    this.restoreScrollAfterSync();
    this.mountStatusPill();
    this.mountDelegatedPopovers();
    this.trackManualScroll();
    this.connect();
  }

  private restoreScrollAfterSync(): void {
    try {
      const saved = sessionStorage.getItem(SCROLL_STORAGE_KEY);
      if (saved !== null) {
        sessionStorage.removeItem(SCROLL_STORAGE_KEY);
        const y = Number(saved);
        if (Number.isFinite(y)) {
          requestAnimationFrame(() => window.scrollTo(0, y));
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  private trackManualScroll(): void {
    const markManual = () => {
      if (!this.programmaticScroll) {
        this.lastManualScrollAt = Date.now();
      }
    };
    window.addEventListener("wheel", markManual, { passive: true });
    window.addEventListener("touchmove", markManual, { passive: true });
    window.addEventListener("scroll", markManual, { passive: true });
  }

  private mountStatusPill(): void {
    const pill = document.createElement("div");
    pill.className = "prozen-pill";
    pill.innerHTML = `
      <span class="prozen-dot disconnected"></span>
      <span class="prozen-status-text">Connecting…</span>
      <span class="prozen-pill-details">
        <span class="prozen-unsynced-count" style="display:none"></span>
        <button type="button" class="prozen-btn prozen-resync-btn" title="Refresh Pass-1 preview &amp; cache (resolves new links, cross-refs, citations, and code outputs)">Re-sync</button>
        <button type="button" class="prozen-btn prozen-render-btn" title="Run a real full Quarto render (writes final output HTML)">Full Render</button>
        <button type="button" class="prozen-btn prozen-scroll-btn active" title="Toggle cursor scroll sync">Scroll: On</button>
      </span>
      <button type="button" class="prozen-toggle-btn" title="Collapse/expand">▾</button>
    `;

    this.pillEl = pill;
    this.dotEl = pill.querySelector(".prozen-dot")!;
    this.statusTextEl = pill.querySelector(".prozen-status-text")!;
    this.unsyncedEl = pill.querySelector(".prozen-unsynced-count")!;
    this.resyncBtn = pill.querySelector(".prozen-resync-btn")!;
    this.renderBtn = pill.querySelector(".prozen-render-btn")!;
    this.scrollBtn = pill.querySelector(".prozen-scroll-btn")!;
    const toggleBtn = pill.querySelector<HTMLButtonElement>(".prozen-toggle-btn")!;

    this.unsyncedEl.addEventListener("click", () => {
      const target = document.querySelector<HTMLElement>(
        ".prozen-unsynced-cell, .prozen-unsynced-inline, .prozen-unsynced-xref",
      );
      if (target) {
        this.programmaticScroll = true;
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        setTimeout(() => {
          this.programmaticScroll = false;
        }, 350);
      }
    });

    this.resyncBtn.addEventListener("click", () => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "resync_request" }));
      } else {
        void fetch("/api/resync", { method: "POST" });
      }
    });

    this.renderBtn.addEventListener("click", () => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "render_request" }));
      } else {
        void fetch("/api/render", { method: "POST" });
      }
    });

    this.scrollBtn.addEventListener("click", () => {
      this.scrollSyncEnabled = !this.scrollSyncEnabled;
      this.scrollBtn.textContent = this.scrollSyncEnabled ? "Scroll: On" : "Scroll: Off";
      this.scrollBtn.classList.toggle("active", this.scrollSyncEnabled);
    });

    toggleBtn.addEventListener("click", () => {
      const collapsed = pill.classList.toggle("collapsed");
      toggleBtn.textContent = collapsed ? "▸" : "▾";
    });

    document.body.appendChild(pill);
  }

  private updatePillUI(errorMsg?: string): void {
    this.dotEl.classList.remove("syncing", "disconnected");

    if (!this.connected) {
      this.dotEl.classList.add("disconnected");
      this.statusTextEl.textContent = "Disconnected";
      this.resyncBtn.disabled = true;
      this.renderBtn.disabled = true;
    } else if (this.syncing) {
      this.dotEl.classList.add("syncing");
      this.statusTextEl.textContent = "Syncing preview…";
      this.resyncBtn.disabled = true;
      this.renderBtn.disabled = this.rendering;
    } else if (this.rendering) {
      this.dotEl.classList.add("syncing");
      this.statusTextEl.textContent = "Full rendering…";
      this.resyncBtn.disabled = false;
      this.renderBtn.disabled = true;
    } else if (errorMsg) {
      this.dotEl.classList.add("disconnected");
      this.statusTextEl.textContent = "Render error";
      this.pillEl.title = errorMsg;
      this.resyncBtn.disabled = false;
      this.renderBtn.disabled = false;
    } else if (this.renderNotice) {
      this.pillEl.title = "";
      this.statusTextEl.textContent = this.renderNotice;
      this.resyncBtn.disabled = false;
      this.renderBtn.disabled = false;
    } else {
      this.pillEl.title = "";
      this.statusTextEl.textContent =
        this.editors.length > 0 ? `Live (${this.editors.join(", ")})` : "Watching files";
      this.resyncBtn.disabled = false;
      this.renderBtn.disabled = false;
    }

    const allReasons: string[] = [];
    for (const [file, list] of this.unsyncedByFile.entries()) {
      for (const reason of list) {
        allReasons.push(`${file}: ${reason}`);
      }
    }
    if (allReasons.length > 0) {
      this.unsyncedEl.style.display = "";
      this.unsyncedEl.textContent = `${allReasons.length} unsynced`;
      this.unsyncedEl.title = `Unsynced items (click to jump):\n• ${allReasons.slice(0, 10).join("\n• ")}`;
    } else {
      this.unsyncedEl.style.display = "none";
      this.unsyncedEl.title = "";
    }
  }

  private mountDelegatedPopovers(): void {
    const pop = document.createElement("div");
    pop.className = "prozen-popover";
    document.body.appendChild(pop);
    this.popoverEl = pop;

    const showPopover = (target: Element, html: string) => {
      pop.innerHTML = html;
      const rect = target.getBoundingClientRect();
      pop.classList.add("visible");
      const popRect = pop.getBoundingClientRect();
      const top =
        rect.top - popRect.height - 10 > 8
          ? rect.top - popRect.height - 10
          : Math.min(window.innerHeight - popRect.height - 8, rect.bottom + 10);
      const left = Math.max(8, Math.min(window.innerWidth - popRect.width - 8, rect.left));
      pop.style.top = `${top}px`;
      pop.style.left = `${left}px`;
    };

    const hidePopover = () => {
      pop.classList.remove("visible");
    };

    document.addEventListener("mouseover", (ev) => {
      const target = ev.target as Element | null;
      if (!target) return;

      const citeLink = target.closest<HTMLElement>("[data-prozen-cite]");
      if (citeLink && this.manifest) {
        const key = citeLink.getAttribute("data-prozen-cite");
        const info = key ? this.manifest.citations[key] : undefined;
        if (info?.hoverHtml) {
          showPopover(citeLink, info.hoverHtml);
          return;
        }
      }

      const fnLink = target.closest<HTMLAnchorElement>("a.footnote-ref[href^='#']");
      if (fnLink) {
        const fnId = fnLink.getAttribute("href")?.slice(1);
        const fnEl = fnId ? document.getElementById(fnId) : null;
        if (fnEl) {
          showPopover(fnLink, fnEl.innerHTML);
          return;
        }
      }
    });

    document.addEventListener("mouseout", (ev) => {
      const target = ev.target as Element | null;
      if (target?.closest("[data-prozen-cite], a.footnote-ref")) {
        hidePopover();
      }
    });
  }

  private connect(): void {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/__prozen/ws`);
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.connected = true;
      this.reconnectDelayMs = 300;
      ws.send(JSON.stringify({ type: "hello", role: "browser" }));
      this.updatePillUI();
    });

    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as ServerToClientMessage;
        this.handleMessage(msg);
      } catch {
        // Ignore malformed messages
      }
    });

    ws.addEventListener("close", () => {
      this.connected = false;
      this.ws = null;
      this.updatePillUI();
      setTimeout(() => this.connect(), this.reconnectDelayMs);
      this.reconnectDelayMs = Math.min(1500, Math.round(this.reconnectDelayMs * 1.5));
    });
  }

  private handleMessage(msg: ServerToClientMessage): void {
    switch (msg.type) {
      case "connected": {
        const prev = this.manifest;
        this.manifest = msg.manifest;
        this.syncing = msg.syncing;
        this.rendering = Boolean(msg.rendering);
        this.editors = msg.editors;
        // If reconnecting after a server restart with a fresh Pass-1 render or different document,
        // reload the existing tab in place while preserving scroll position.
        if (
          prev &&
          (prev.renderedAt !== msg.manifest.renderedAt ||
            prev.rootFile !== msg.manifest.rootFile ||
            prev.docDir !== msg.manifest.docDir)
        ) {
          try {
            sessionStorage.setItem(SCROLL_STORAGE_KEY, String(window.scrollY));
          } catch {
            // Ignore storage errors
          }
          location.reload();
          return;
        }
        this.updatePillUI();
        break;
      }
      case "editor_status": {
        this.editors = msg.editors;
        this.updatePillUI();
        break;
      }
      case "patch_file": {
        this.patchFile(msg.file, msg.content, msg.cursorLine);
        break;
      }
      case "scroll_to": {
        this.scrollToLine(msg.file, msg.line);
        break;
      }
      case "sync_started": {
        this.syncing = true;
        this.updatePillUI();
        break;
      }
      case "sync_complete": {
        this.syncing = false;
        this.manifest = msg.manifest;
        try {
          sessionStorage.setItem(SCROLL_STORAGE_KEY, String(window.scrollY));
        } catch {
          // Ignore storage errors
        }
        location.reload();
        break;
      }
      case "sync_error": {
        this.syncing = false;
        console.error("[prozen] Quarto sync failed:\n" + msg.message);
        this.updatePillUI(msg.message);
        break;
      }
      case "render_started": {
        this.rendering = true;
        this.renderNotice = null;
        this.updatePillUI();
        break;
      }
      case "render_complete": {
        this.rendering = false;
        const secs = (msg.durationMs / 1000).toFixed(1);
        this.renderNotice = `Rendered (${secs}s)`;
        if (this.renderNoticeTimer) clearTimeout(this.renderNoticeTimer);
        this.renderNoticeTimer = setTimeout(() => {
          this.renderNotice = null;
          this.updatePillUI();
        }, 4000);
        this.updatePillUI();
        break;
      }
      case "render_error": {
        this.rendering = false;
        console.error("[prozen] Full Quarto render failed:\n" + msg.message);
        this.updatePillUI(msg.message);
        break;
      }
      case "css_reload": {
        this.reloadStylesheets();
        break;
      }
      case "citations_update": {
        if (this.manifest) {
          this.manifest.citations = msg.citations;
        }
        break;
      }
    }
  }

  private patchFile(file: string, content: string, cursorLine?: number): void {
    if (!this.manifest) return;

    const { chunks } = splitByIncludes(content, true);
    const proseChunks = chunks.filter((c) => c.type === "prose");
    const cellOccurrences = new Map<string, number>();
    const inlineOccurrences = new Map<string, number>();
    const liveCellIds = new Set<string>(this.hydrated.cellCache.get(file)?.keys() ?? []);

    const fileReasons: string[] = [];

    for (const chunk of proseChunks) {
      const regionId = makeRegionId(file, chunk.chunkIndex);
      const result = renderQuartoChunk(this.md, chunk.content, {
        manifest: this.manifest,
        file,
        lineOffset: chunk.startLine,
        cellOccurrences,
        inlineOccurrences,
        liveCellIds,
        unsyncedCount: 0,
        unsyncedReasons: [],
      });

      fileReasons.push(...result.unsyncedReasons);
      morphRegion(this.hydrated, file, regionId, result.html);
    }

    this.unsyncedByFile.set(file, fileReasons);
    this.updatePillUI();

    if (typeof cursorLine === "number") {
      this.scrollToLine(file, cursorLine);
    }
  }

  private scrollToLine(file: string, line: number): void {
    if (!this.scrollSyncEnabled) return;
    if (Date.now() - this.lastManualScrollAt < MANUAL_SCROLL_PAUSE_MS) return;

    const hosts = Array.from(this.hydrated.regionHosts.values()).filter(
      (h) => h.getAttribute(MARKERS.fileAttr) === file,
    );
    if (hosts.length === 0) return;

    let bestEl: HTMLElement | null = null;
    let bestDist = Infinity;

    for (const host of hosts) {
      const candidates = host.querySelectorAll<HTMLElement>(`[${MARKERS.lineAttr}]`);
      for (const el of candidates) {
        const elLine = Number(el.getAttribute(MARKERS.lineAttr));
        if (!Number.isFinite(elLine)) continue;
        const dist = Math.abs(elLine - line);
        if (dist < bestDist) {
          bestDist = dist;
          bestEl = el;
        }
      }
    }

    if (bestEl) {
      this.programmaticScroll = true;
      bestEl.scrollIntoView({ behavior: "smooth", block: "center" });
      setTimeout(() => {
        this.programmaticScroll = false;
      }, 350);
    }
  }

  private reloadStylesheets(): void {
    const bust = `prozen_t=${Date.now()}`;
    const links = document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]');
    for (const link of links) {
      const href = link.getAttribute("href");
      if (!href || (href.startsWith("/__prozen/") && !href.startsWith("/__prozen/repo/"))) continue;
      const cleanHref = href.replace(/([?&])prozen_t=\d+/, "$1").replace(/[?&]$/, "");
      const sep = cleanHref.includes("?") ? "&" : "?";
      link.setAttribute("href", `${cleanHref}${sep}${bust}`);
    }
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => new ProzenClient());
  } else {
    new ProzenClient();
  }
}
