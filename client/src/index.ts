import {
  type EditLayoutMode,
  type PreviewManifest,
  type ProzenAwarenessState,
  type ProzenUserIdentity,
  type RelayBranchInfo,
  type RelayBranchPeerPresence,
  type RelayRevisionDetail,
  type ServerToClientMessage,
  type SessionCapabilities,
  type SessionRole,
  CRDT_MSG_AWARENESS,
  CRDT_MSG_SYNC,
  MARKERS,
  Y,
  addAnchoredComment,
  awarenessProtocol,
  decoding,
  encodeAwarenessUpdateFrame,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encoding,
  getCommentsArray,
  getFilesMap,
  lineRangeToOffsets,
  makeRegionId,
  normalizePageRoute,
  splitByIncludes,
  syncProtocol,
} from "@prozen/shared";
import { ProzenCommentsPanel } from "./comments-ui.ts";
import { LOCAL_EDIT_ORIGIN, ProzenBlockEditor } from "./editor.ts";
import { HISTORY_KEEP_OPEN_KEY, ProzenHistoryPanel } from "./history-ui.ts";
import { hydrateDocument, morphRegion, type HydratedState } from "./morph.ts";
import { annotatePass1Region } from "./pass1-annotate.ts";
import {
  type DomBoundaryPoint,
  PreviewCursorController,
  resolveMarkdownOffsetInBlock,
  resolveMarkdownSelectionFromPreview,
} from "./preview-cursor.ts";
import { type ActiveEditRange, createQuartoRenderer, renderQuartoChunk } from "./renderer.ts";
import { ProzenTocSync } from "./toc.ts";
import {
  SandboxHistoryStore,
  type SandboxHistorySeed,
  type SandboxHistoryWireState,
} from "./sandbox-history.ts";

const SCROLL_STORAGE_KEY = "prozen:savedScrollY";
const NAV_TARGET_STORAGE_KEY = "prozen:pendingNavTarget";
const PREFS_STORAGE_KEY = "prozen:prefs:v1";
const TAB_USER_NAME_KEY = "prozen:tabUserName";
const TAB_USER_COLOR_KEY = "prozen:tabUserColor";
const VERIFIED_NAME_STORAGE_PREFIX = "prozen:verifiedDisplayName:";
const MANUAL_SCROLL_PAUSE_MS = 2500;
const WS_FALLBACK_TIMEOUT_MS = 1800;
const REMOTE_WS_ORIGIN = Symbol("prozen:remote-ws");

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const USER_COLORS = [
  "#2563eb",
  "#7c3aed",
  "#db2777",
  "#059669",
  "#d97706",
  "#0891b2",
  "#dc2626",
];

interface UserPrefs {
  browserEditEnabled: boolean;
  editLayout: EditLayoutMode;
  userName: string;
  userColor: string;
}

function normalizeEditLayout(value: unknown): EditLayoutMode {
  if (value === "source" || value === "split-vertical" || value === "split") {
    return value;
  }
  return "split";
}

function loadUserPrefs(): UserPrefs {
  const defaultColor = USER_COLORS[Math.floor(Math.random() * USER_COLORS.length)] ?? "#2563eb";
  const defaults: UserPrefs = {
    browserEditEnabled: true,
    editLayout: "split",
    userName: "You",
    userColor: defaultColor,
  };
  let base = defaults;
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(defaults));
    } else {
      const parsed = JSON.parse(raw) as Partial<UserPrefs>;
      base = {
        browserEditEnabled:
          typeof parsed.browserEditEnabled === "boolean"
            ? parsed.browserEditEnabled
            : defaults.browserEditEnabled,
        editLayout: normalizeEditLayout(parsed.editLayout),
        userName:
          typeof parsed.userName === "string" && parsed.userName.trim()
            ? parsed.userName.trim()
            : defaults.userName,
        userColor:
          typeof parsed.userColor === "string" && /^#[0-9a-fA-F]{6}$/.test(parsed.userColor)
            ? parsed.userColor
            : defaults.userColor,
      };
    }
  } catch {
    base = defaults;
  }

  // Per-tab sessionStorage override lets two tabs in the same browser maintain distinct names/colors
  // across branch switches and reloads without overwriting each other!
  try {
    const tabName = sessionStorage.getItem(TAB_USER_NAME_KEY)?.trim();
    if (tabName) base = { ...base, userName: tabName };
    const tabColor = sessionStorage.getItem(TAB_USER_COLOR_KEY)?.trim();
    if (tabColor && /^#[0-9a-fA-F]{6}$/.test(tabColor)) {
      base = { ...base, userColor: tabColor };
    }
  } catch {
    // Ignore storage errors
  }
  return base;
}

function saveUserPrefs(prefs: UserPrefs): void {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage errors (private mode, etc.)
  }
}

function saveTabIdentity(name: string, color: string): void {
  try {
    sessionStorage.setItem(TAB_USER_NAME_KEY, name);
    sessionStorage.setItem(TAB_USER_COLOR_KEY, color);
  } catch {
    // Ignore storage errors
  }
}

function loadVerifiedDisplayName(email: string): string | null {
  try {
    const val = localStorage.getItem(`${VERIFIED_NAME_STORAGE_PREFIX}${email.trim().toLowerCase()}`)?.trim();
    return val ? val.slice(0, 48) : null;
  } catch {
    return null;
  }
}

function saveVerifiedDisplayName(email: string, name: string): void {
  try {
    const key = `${VERIFIED_NAME_STORAGE_PREFIX}${email.trim().toLowerCase()}`;
    const cleaned = name.trim().slice(0, 48);
    if (cleaned) {
      localStorage.setItem(key, cleaned);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage errors
  }
}

export interface RelayPageMeta {
  mode: "local" | "relay";
  basePath: string;
  branchId: string;
  pageRoute?: string;
}

export function readRelayMetaFromDocument(doc: Document): RelayPageMeta {
  const modeMeta = doc.querySelector('meta[name="prozen-mode"]')?.getAttribute("content")?.trim();
  const baseMeta = doc.querySelector('meta[name="prozen-base"]')?.getAttribute("content")?.trim() ?? "";
  const branchMeta = doc.querySelector('meta[name="prozen-branch"]')?.getAttribute("content")?.trim() ?? "";
  const pageMeta = doc.querySelector('meta[name="prozen-page"]')?.getAttribute("content")?.trim() ?? "";
  const mode: "local" | "relay" = modeMeta === "relay" ? "relay" : "local";
  const basePath = baseMeta.replace(/\/+$/, "");
  const branchId = branchMeta || "main";
  const meta: RelayPageMeta = { mode, basePath, branchId };
  if (pageMeta) {
    meta.pageRoute = normalizePageRoute(pageMeta);
  }
  return meta;
}

function defaultCapabilitiesForMode(mode: "local" | "relay", browserEdit: boolean): SessionCapabilities {
  if (mode === "relay") {
    return {
      canComment: true,
      canEdit: browserEdit,
      canCheckpoint: browserEdit,
      canRollback: browserEdit,
      canBranch: browserEdit,
      canResync: false,
      canFullRender: false,
      canViewHistory: true,
      canViewAllBranches: false,
      allowedBranches: "main",
      commentLevel: browserEdit ? "moderate" : "own",
      canResolveAnyComment: browserEdit,
      canDeleteAnyComment: browserEdit,
    };
  }
  return {
    canComment: true,
    canEdit: browserEdit,
    canCheckpoint: false,
    canRollback: false,
    canBranch: false,
    canResync: true,
    canFullRender: true,
    canViewHistory: false,
    canViewAllBranches: false,
    allowedBranches: "main",
    commentLevel: "moderate",
    canResolveAnyComment: true,
    canDeleteAnyComment: true,
  };
}

export interface LocalSandboxConfig {
  manifest: PreviewManifest;
  files: Record<string, string>;
  /** Optional custom status pill label (defaults to "Live Sandbox") */
  statusLabel?: string;
  /** Optional per-instance display name (does not overwrite localStorage) */
  userName?: string;
  /** Optional per-instance accent color (does not overwrite localStorage) */
  userColor?: string;
  /** Optional BroadcastChannel name for live multi-tab / side-by-side CRDT sync */
  broadcastChannel?: string;
  /** Optional in-browser History / Branching seed so the History drawer & Git graph work offline */
  history?: SandboxHistorySeed;
  /** Optional starting editor layout without modifying localStorage */
  initialLayout?: EditLayoutMode;
}

export class ProzenClient {
  private md = createQuartoRenderer();
  private hydrated: HydratedState;
  private tocSync: ProzenTocSync;
  private manifest: PreviewManifest | null = null;
  private transport: "none" | "ws" | "sse" = "none";
  private ws: WebSocket | null = null;
  private es: EventSource | null = null;
  private sseClientId: number | null = null;
  private sseSendChain: Promise<void> = Promise.resolve();
  private wsEverConnected = false;
  private wsFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelayMs = 400;

  // Relay & capability state
  private mode: "local" | "relay";
  private basePath: string;
  private branchId: string;
  private pageRoute: string | null;
  private branches: RelayBranchInfo[] = [];
  private role: SessionRole = "host";
  private capabilities: SessionCapabilities;
  private verifiedUser: { name: string; email?: string } | null = null;
  private verifiedCustomName: string | null = null;
  private profileSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private isPreviewingRevision = false;
  private openCommentCount = 0;
  private totalCommentCount = 0;

  // CRDT state (shared session Y.Doc + Awareness)
  private ydoc = new Y.Doc();
  private awareness = new awarenessProtocol.Awareness(this.ydoc);
  private crdtSynced = false;
  private staleFiles = new Set<string>();
  private observedYTexts = new WeakSet<Y.Text>();
  private morphedFiles = new Set<string>();

  // Editing & per-user preferences
  private prefs: UserPrefs = loadUserPrefs();
  private serverBrowserEdit = true;
  private activeEditor: ProzenBlockEditor | null = null;
  private activeEditFile: string | null = null;
  private previewCursor = new PreviewCursorController();
  private suppressNextPreviewClick = false;

  private connected = false;
  private sandboxStatusLabel: string | null = null;
  private sandboxChannel: BroadcastChannel | null = null;
  private sandboxHistory: SandboxHistoryStore | null = null;
  private sandboxPeerId = `peer_${Math.random().toString(36).slice(2, 10)}`;
  private sandboxPeers = new Map<string, RelayBranchPeerPresence>();
  private sandboxBranchStates = new Map<string, Uint8Array>();
  private syncing = false;
  private rendering = false;
  private renderNotice: string | null = null;
  private renderNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private editors: string[] = [];
  private scrollSyncEnabled = true;
  private unsyncedByFile = new Map<string, string[]>();

  private lastManualScrollAt = 0;
  private programmaticScroll = false;

  // UI elements
  private pillEl!: HTMLDivElement;
  private dotEl!: HTMLSpanElement;
  private statusTextEl!: HTMLSpanElement;
  private peersEl!: HTMLSpanElement;
  private unsyncedEl!: HTMLSpanElement;
  private historyBtn!: HTMLButtonElement;
  private commentsBtn!: HTMLButtonElement;
  private configBtn!: HTMLButtonElement;
  private configPopoverEl!: HTMLDivElement;
  private resyncBtn!: HTMLButtonElement;
  private resyncProjectBtn!: HTMLButtonElement;
  private renderBtn!: HTMLButtonElement;
  private scrollBtn!: HTMLButtonElement;
  private popoverEl!: HTMLDivElement;
  private toastEl!: HTMLDivElement;
  private historyPanel: ProzenHistoryPanel | null = null;
  private commentsPanel!: ProzenCommentsPanel;

  constructor(options: { autoConnect?: boolean } = {}) {
    const pageMeta = readRelayMetaFromDocument(document);
    this.mode = pageMeta.mode;
    this.basePath = pageMeta.basePath;
    this.branchId = pageMeta.branchId;
    this.pageRoute = pageMeta.pageRoute ?? null;
    this.capabilities = defaultCapabilitiesForMode(this.mode, true);

    this.hydrated = hydrateDocument(document);
    this.tocSync = new ProzenTocSync(document, window);
    this.tocSync.mount();
    this.applyDomPrefs();
    this.setupCrdtListeners();
    this.restoreScrollAfterSync();
    this.mountStatusPill();
    this.mountConfigPopover();
    this.mountToast();
    this.mountCollaborationPanels();
    this.mountDelegatedPopovers();
    this.mountBlockEditing();
    this.trackManualScroll();
    this.syncCapabilitiesUI();
    if (options.autoConnect !== false) {
      this.connect();
    }

    window.addEventListener("beforeunload", () => {
      this.awareness.setLocalState(null);
    });
  }

  private get userIdentity(): ProzenUserIdentity {
    if (this.verifiedUser?.email) {
      return {
        name: this.verifiedCustomName || this.verifiedUser.name || "You",
        color: this.prefs.userColor,
        email: this.verifiedUser.email,
      };
    }
    return {
      name: this.prefs.userName || "You",
      color: this.prefs.userColor,
    };
  }

  private supportsLocalEditor(): boolean {
    return this.mode === "local" && this.sandboxStatusLabel === null;
  }

  private isBrowserEditActive(): boolean {
    return (
      !this.isPreviewingRevision &&
      this.capabilities.canEdit &&
      this.serverBrowserEdit &&
      (!this.supportsLocalEditor() || this.prefs.browserEditEnabled)
    );
  }

  private applyDomPrefs(): void {
    document.documentElement.setAttribute(
      "data-prozen-edit-mode",
      this.isBrowserEditActive() ? "active" : "preview",
    );
    document.documentElement.setAttribute("data-prozen-edit-layout", this.prefs.editLayout);
    document.documentElement.setAttribute("data-prozen-mode", this.mode);
  }

  private setupCrdtListeners(): void {
    // Forward local Y.Doc updates to server over binary WebSocket frame
    this.ydoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE_WS_ORIGIN) return;
      this.sendBinary(encodeSyncUpdateFrame(update));
    });

    // Forward local Awareness updates to server
    this.awareness.on(
      "update",
      (
        changes: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown,
      ) => {
        if (origin !== REMOTE_WS_ORIGIN) {
          const changed = [...changes.added, ...changes.updated, ...changes.removed];
          if (changed.length > 0) {
            this.sendBinary(encodeAwarenessUpdateFrame(this.awareness, changed));
          }
        }
        this.renderRemotePresence();
        this.updatePillUI();
      },
    );

    // Observe files added/updated inside Y.Map<Y.Text>("files")
    const filesMap = getFilesMap(this.ydoc);
    filesMap.observe((event) => {
      for (const relFile of event.keysChanged) {
        const yText = filesMap.get(relFile);
        if (yText) {
          this.attachYTextObserver(relFile, yText);
        }
      }
    });
  }

  private attachYTextObserver(relFile: string, yText: Y.Text): void {
    if (this.observedYTexts.has(yText)) return;
    this.observedYTexts.add(yText);

    yText.observe((_ev, tr) => {
      if (!this.crdtSynced || this.isPreviewingRevision) return;
      if (!this.isFileOnActivePage(relFile)) return;
      // Refresh live DOM whenever a file changes (from local typing, remote peer, Neovim, or disk)
      const content = yText.toString();
      this.patchFile(relFile, content);
      if (tr.origin === LOCAL_EDIT_ORIGIN) {
        // Keep remote presence badges aligned if lines shifted
        this.renderRemotePresence();
      }
    });
  }

  private get scrollStorageKey(): string {
    return this.pageRoute ? `${SCROLL_STORAGE_KEY}:${this.pageRoute}` : SCROLL_STORAGE_KEY;
  }

  private isFileOnActivePage(relFile: string): boolean {
    if (!this.manifest) return false;
    const regionKeys = Object.keys(this.manifest.regions);
    if (regionKeys.length === 0) return true;
    return relFile in this.manifest.regions;
  }

  private resolveRouteUrl(route: string): string {
    const norm = normalizePageRoute(route);
    if (this.mode === "relay") {
      const prefix =
        this.branchId && this.branchId !== "main"
          ? `${this.basePath}/b/${encodeURIComponent(this.branchId)}`
          : this.basePath;
      return `${prefix}/${norm}`;
    }
    return `/${norm}`;
  }

  public navigateToRoute(route: string, target?: { file?: string; line?: number }): void {
    const norm = normalizePageRoute(route);
    if (this.pageRoute && norm === this.pageRoute) {
      if (target?.file && typeof target.line === "number") {
        this.scrollToLine(target.file, target.line);
      }
      return;
    }
    if (target?.file && typeof target.line === "number") {
      try {
        sessionStorage.setItem(
          NAV_TARGET_STORAGE_KEY,
          JSON.stringify({ route: norm, file: target.file, line: target.line }),
        );
      } catch {
        // Ignore storage errors
      }
    }
    window.location.href = this.resolveRouteUrl(norm);
  }

  private onInitialCrdtSynced(): void {
    this.crdtSynced = true;
    const filesMap = getFilesMap(this.ydoc);
    for (const [relFile, yText] of filesMap.entries()) {
      this.attachYTextObserver(relFile, yText);
      if (!this.isFileOnActivePage(relFile)) continue;
      const content = yText.toString();
      if (this.staleFiles.has(relFile) || this.morphedFiles.has(relFile)) {
        this.patchFile(relFile, content);
      } else {
        this.annotatePass1File(relFile, content);
      }
    }
    this.staleFiles.clear();
    this.renderRemotePresence();
    this.commentsPanel.refreshMarkers();
    this.updatePillUI();

    // Apply any pending cross-page navigation scroll target
    try {
      const rawNav = sessionStorage.getItem(NAV_TARGET_STORAGE_KEY);
      if (rawNav) {
        const parsed = JSON.parse(rawNav) as { route?: string; file?: string; line?: number };
        if (!parsed.route || !this.pageRoute || parsed.route === this.pageRoute) {
          sessionStorage.removeItem(NAV_TARGET_STORAGE_KEY);
          if (parsed.file && typeof parsed.line === "number") {
            requestAnimationFrame(() => this.scrollToLine(parsed.file!, parsed.line!));
          }
        }
      }
    } catch {
      // Ignore storage errors
    }
  }

  private annotatePass1File(file: string, content: string): void {
    const { chunks } = splitByIncludes(content, true);
    const proseChunks = chunks.filter((c) => c.type === "prose");
    for (const chunk of proseChunks) {
      const regionId = makeRegionId(file, chunk.chunkIndex);
      const host = this.hydrated.regionHosts.get(regionId);
      if (!host) continue;
      annotatePass1Region(host, this.md, file, regionId, chunk.content, chunk.startLine);
    }
  }

  private restoreScrollAfterSync(): void {
    try {
      const saved = sessionStorage.getItem(this.scrollStorageKey);
      if (saved !== null) {
        sessionStorage.removeItem(this.scrollStorageKey);
        const y = Number(saved);
        if (Number.isFinite(y)) {
          requestAnimationFrame(() => {
            window.scrollTo(0, y);
            this.tocSync.scheduleSync();
          });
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
      <span class="prozen-peers-bar" style="display:none"></span>
      <span class="prozen-pill-details">
        <span class="prozen-unsynced-count" style="display:none"></span>
        <button type="button" class="prozen-btn prozen-history-btn" style="display:none" title="View change history, diffs, rollback, and branches">History</button>
        <button type="button" class="prozen-btn prozen-comments-btn" title="Open anchored comments">Comments</button>
        <button type="button" class="prozen-btn prozen-config-btn" title="Configure in-browser editing &amp; layout">Edit: H-Split ⚙</button>
        <button type="button" class="prozen-btn prozen-resync-btn" title="Refresh Pass-1 preview &amp; cache (resolves new links, cross-refs, citations, and code outputs)">Re-sync</button>
        <button type="button" class="prozen-btn prozen-resync-project-btn" style="display:none" title="Re-render the full Quarto project Pass-1 preview (rebuilds sidebar, cross-page xrefs, search index, and _quarto.yml changes)">Re-sync Project</button>
        <button type="button" class="prozen-btn prozen-render-btn" title="Run a real full Quarto render (writes final output HTML)">Full Render</button>
        <button type="button" class="prozen-btn prozen-scroll-btn active" title="Toggle cursor scroll sync">Scroll: On</button>
      </span>
      <button type="button" class="prozen-toggle-btn" title="Collapse/expand">▾</button>
    `;

    this.pillEl = pill;
    this.dotEl = pill.querySelector(".prozen-dot")!;
    this.statusTextEl = pill.querySelector(".prozen-status-text")!;
    this.peersEl = pill.querySelector(".prozen-peers-bar")!;
    this.unsyncedEl = pill.querySelector(".prozen-unsynced-count")!;
    this.historyBtn = pill.querySelector(".prozen-history-btn")!;
    this.commentsBtn = pill.querySelector(".prozen-comments-btn")!;
    this.configBtn = pill.querySelector(".prozen-config-btn")!;
    this.resyncBtn = pill.querySelector(".prozen-resync-btn")!;
    this.resyncProjectBtn = pill.querySelector(".prozen-resync-project-btn")!;
    this.renderBtn = pill.querySelector(".prozen-render-btn")!;
    this.scrollBtn = pill.querySelector(".prozen-scroll-btn")!;
    const toggleBtn = pill.querySelector<HTMLButtonElement>(".prozen-toggle-btn")!;

    this.historyBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.commentsPanel.close();
      this.historyPanel?.toggle();
      this.historyBtn.classList.toggle("active", Boolean(this.historyPanel?.isOpen()));
      this.commentsBtn.classList.remove("active");
    });

    this.commentsBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.historyPanel?.close();
      this.commentsPanel.toggle();
      this.commentsBtn.classList.toggle("active", this.commentsPanel.isOpen());
      this.historyBtn.classList.remove("active");
    });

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

    this.configBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const open = this.configPopoverEl.classList.toggle("visible");
      this.configBtn.classList.toggle("active", open || this.isBrowserEditActive());
      if (open) {
        this.syncConfigPopoverUI();
      }
    });

    this.resyncBtn.addEventListener("click", () => {
      if (!this.capabilities.canResync) return;
      this.sendCommand(
        {
          type: "resync_request",
          page: this.pageRoute ?? undefined,
        },
        "/api/resync",
      );
    });

    this.resyncProjectBtn.addEventListener("click", () => {
      if (!this.capabilities.canResync) return;
      this.sendCommand(
        {
          type: "resync_request",
          fullProject: true,
        },
        "/api/resync",
      );
    });

    this.renderBtn.addEventListener("click", () => {
      if (!this.capabilities.canFullRender) return;
      this.sendCommand({ type: "render_request" }, "/api/render");
    });

    this.scrollBtn.addEventListener("click", () => {
      this.scrollSyncEnabled = !this.scrollSyncEnabled;
      this.scrollBtn.textContent = this.scrollSyncEnabled ? "Scroll: On" : "Scroll: Off";
      this.scrollBtn.classList.toggle("active", this.scrollSyncEnabled);
    });

    toggleBtn.addEventListener("click", () => {
      const collapsed = pill.classList.toggle("collapsed");
      toggleBtn.textContent = collapsed ? "▸" : "▾";
      if (collapsed) {
        this.configPopoverEl.classList.remove("visible");
      }
    });

    document.body.appendChild(pill);
  }

  private mountConfigPopover(): void {
    const panel = document.createElement("div");
    panel.className = "prozen-config-popover";
    panel.innerHTML = `
      <div class="prozen-config-header">
        <span>Prozen Editor Settings</span>
        <button type="button" class="prozen-config-close" title="Close">×</button>
      </div>
      <div class="prozen-config-row prozen-edit-mode-row">
        <div class="prozen-config-label">Editing Mode</div>
        <div class="prozen-config-seg" data-group="mode">
          <button type="button" class="prozen-config-opt" data-mode="browser">In-browser</button>
          <button type="button" class="prozen-config-opt" data-mode="external">External / Preview</button>
        </div>
        <div class="prozen-config-note prozen-readonly-note" style="display:none">
          Server started with <code>--no-edit</code> (read-only preview).
        </div>
      </div>
      <div class="prozen-config-row prozen-layout-row">
        <div class="prozen-config-label">Block View (per user)</div>
        <div class="prozen-config-seg" data-group="layout">
          <button type="button" class="prozen-config-opt" data-layout="split" title="Horizontal split: Markdown editor above rendered preview">Horizontal</button>
          <button type="button" class="prozen-config-opt" data-layout="split-vertical" title="Vertical split: Markdown editor beside rendered preview">Vertical</button>
          <button type="button" class="prozen-config-opt" data-layout="source" title="Show only the Markdown block while editing">MD only</button>
        </div>
      </div>
      <div class="prozen-config-row">
        <label class="prozen-config-label" for="prozen-user-name-input">Display Name</label>
        <input id="prozen-user-name-input" class="prozen-config-input" type="text" maxlength="48" placeholder="You" />
        <div class="prozen-config-email-note" style="display:none"></div>
      </div>
      <div class="prozen-config-hint">
        Click any prose block to edit raw Markdown. Code cells stay frozen.
        <br />
        <code>Esc</code> or <code>⌘/Ctrl+Enter</code> closes · <code>⌘/Ctrl+Z</code> undoes.
      </div>
    `;

    this.configPopoverEl = panel;
    document.body.appendChild(panel);

    panel.addEventListener("click", (ev) => ev.stopPropagation());

    panel.querySelector(".prozen-config-close")!.addEventListener("click", () => {
      panel.classList.remove("visible");
    });

    panel.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!this.supportsLocalEditor() || !this.serverBrowserEdit) return;
        const nextEnabled = btn.dataset.mode === "browser";
        this.setBrowserEditEnabled(nextEnabled);
      });
    });

    panel.querySelectorAll<HTMLButtonElement>("[data-layout]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.setEditLayout(normalizeEditLayout(btn.dataset.layout));
      });
    });

    const nameInput = panel.querySelector<HTMLInputElement>("#prozen-user-name-input")!;
    nameInput.value = this.prefs.userName;
    nameInput.addEventListener("input", () => {
      this.setUserDisplayName(nameInput.value);
    });

    document.addEventListener("click", (ev) => {
      const target = ev.target as Node | null;
      if (
        panel.classList.contains("visible") &&
        target &&
        !panel.contains(target) &&
        !this.configBtn.contains(target)
      ) {
        panel.classList.remove("visible");
      }
    });

    this.syncConfigPopoverUI();
  }

  private mountToast(): void {
    const toast = document.createElement("div");
    toast.className = "prozen-toast";
    toast.style.display = "none";
    document.body.appendChild(toast);
    this.toastEl = toast;
  }

  public showToast(message: string, tone: "info" | "warn" | "error" = "info"): void {
    this.toastEl.textContent = message;
    this.toastEl.className = `prozen-toast visible tone-${tone}`;
    this.toastEl.style.display = "";
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      this.toastEl.classList.remove("visible");
      this.toastEl.style.display = "none";
    }, 4500);
  }

  private mountCollaborationPanels(): void {
    this.commentsPanel = new ProzenCommentsPanel({
      doc: this.ydoc,
      canComment: this.capabilities.canComment,
      commentLevel: this.capabilities.commentLevel,
      getUser: () => this.userIdentity,
      getUserIdentity: () => ({
        name: this.userIdentity.name,
        color: this.userIdentity.color,
        email: this.verifiedUser?.email,
        verified: Boolean(this.verifiedUser?.email),
      }),
      onUpdateDisplayName: (name) => this.setUserDisplayName(name),
      onOpen: () => {
        this.historyPanel?.close();
        this.historyBtn?.classList.remove("active");
        this.commentsBtn?.classList.add("active");
      },
      onJumpToFileLine: (file, line) => {
        this.jumpToFileLine(file, line);
      },
      getActivePageFiles: () => {
        if (!this.manifest) return null;
        const keys = Object.keys(this.manifest.regions);
        return keys.length > 0 ? new Set(keys) : null;
      },
      onCountChange: (openCount, totalCount) => {
        this.openCommentCount = openCount;
        this.totalCommentCount = totalCount;
        this.updateCommentsBadge();
      },
    });

    if (this.capabilities.canViewHistory === true) {
      this.ensureHistoryPanel();
    }
  }

  private scheduleProfileSync(displayName: string): void {
    if (this.mode !== "relay" || !this.verifiedUser?.email) return;
    if (this.profileSyncTimer) clearTimeout(this.profileSyncTimer);
    this.profileSyncTimer = setTimeout(() => {
      this.profileSyncTimer = null;
      void fetch(`${this.basePath}/__prozen/profile`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName }),
      }).catch(() => {
        // Best-effort cosmetic label sync; localStorage + Awareness still preserve it
      });
    }, 350);
  }

  private setUserDisplayName(raw: string): void {
    const cleaned = raw.trim().slice(0, 48);
    if (this.verifiedUser?.email) {
      this.verifiedCustomName = cleaned || null;
      saveVerifiedDisplayName(this.verifiedUser.email, cleaned);
      this.publishBaseAwareness();
      this.activeEditor?.setUser(this.userIdentity);
      this.syncConfigPopoverUI();
      this.historyPanel?.updateDisplayNameLabel(this.verifiedUser.email, cleaned || null);
      this.historyPanel?.syncIdentityUI();
      this.commentsPanel?.syncIdentityUI();
      this.scheduleProfileSync(cleaned);
      return;
    }
    this.prefs.userName = cleaned || "You";
    saveTabIdentity(this.prefs.userName, this.prefs.userColor);
    saveUserPrefs(this.prefs);
    this.publishBaseAwareness();
    this.activeEditor?.setUser(this.userIdentity);
    this.syncConfigPopoverUI();
    this.historyPanel?.syncIdentityUI();
    this.commentsPanel?.syncIdentityUI();
  }

  private ensureHistoryPanel(): void {
    if (this.historyPanel) return;
    const sandboxFetch = this.sandboxHistory
      ? this.sandboxHistory.createFetch({
          getCurrentFiles: () => this.snapshotCurrentFiles(),
          applyFiles: (files) => this.replaceSandboxFiles(files),
          getActivePeers: () => this.getSandboxActivePeers(),
          onMutated: () => {
            if (!this.sandboxHistory) return;
            this.branches = this.sandboxHistory.getBranches();
            this.historyPanel?.updateBranches(this.branches, this.branchId);
            this.syncCapabilitiesUI();
            if (this.sandboxChannel) {
              try {
                this.sandboxChannel.postMessage({
                  __prozenSandboxHistory: this.sandboxHistory.exportWireState(),
                });
              } catch {
                // Ignore closed BroadcastChannel
              }
            }
          },
        })
      : undefined;

    this.historyPanel = new ProzenHistoryPanel({
      basePath: this.basePath,
      currentBranchId: this.branchId,
      capabilities: this.capabilities,
      mode: this.sandboxHistory ? "relay" : this.mode,
      fetchFn: sandboxFetch,
      getUserIdentity: () => ({
        name: this.userIdentity.name,
        color: this.userIdentity.color,
        email: this.verifiedUser?.email,
        verified: Boolean(this.verifiedUser?.email),
      }),
      onUpdateDisplayName: (name) => this.setUserDisplayName(name),
      onOpen: () => {
        this.commentsPanel?.close();
        this.commentsBtn?.classList.remove("active");
        this.historyBtn?.classList.add("active");
      },
      onPreviewSnapshot: (detail) => this.enterRevisionPreview(detail),
      onExitPreview: () => this.exitRevisionPreview(),
      onSwitchBranch: (nextBranchId, opts) => this.switchBranch(nextBranchId, opts),
      onBranchActivated: (nextBranchId, branches) => {
        this.branchId = nextBranchId;
        this.branches = branches;
        this.exitRevisionPreview();
        this.syncCapabilitiesUI();
      },
      onToast: (msg, tone) => this.showToast(msg, tone),
    });
    this.restoreHistoryOpenAfterSwitch();
  }

  private restoreHistoryOpenAfterSwitch(): void {
    try {
      if (sessionStorage.getItem(HISTORY_KEEP_OPEN_KEY) === "1") {
        sessionStorage.removeItem(HISTORY_KEEP_OPEN_KEY);
        this.historyPanel?.open();
        this.historyBtn?.classList.add("active");
      }
    } catch {
      // Ignore storage errors
    }
  }

  private enterRevisionPreview(detail: RelayRevisionDetail): void {
    this.closeBlockEditor();
    this.isPreviewingRevision = true;
    this.applyDomPrefs();
    for (const [relFile, content] of Object.entries(detail.files)) {
      this.patchFile(relFile, content);
    }
    this.updatePillUI();
  }

  private exitRevisionPreview(): void {
    if (!this.isPreviewingRevision) return;
    this.isPreviewingRevision = false;
    this.applyDomPrefs();
    const filesMap = getFilesMap(this.ydoc);
    for (const [relFile, yText] of filesMap.entries()) {
      this.patchFile(relFile, yText.toString());
    }
    this.renderRemotePresence();
    this.updatePillUI();
  }

  private switchBranch(nextBranchId: string, options?: { keepHistoryOpen?: boolean }): void {
    if (this.sandboxHistory) {
      if (nextBranchId === this.branchId) return;
      const prevBranchId = this.branchId;
      // Persist unsaved working copy (prose + comments) of the branch we are leaving
      this.sandboxBranchStates.set(prevBranchId, Y.encodeStateAsUpdate(this.ydoc));

      const headFiles = this.sandboxHistory.setBranch(nextBranchId);
      if (!headFiles) return;

      this.exitRevisionPreview();
      // Notify peers on the old branch that we left before switching branchId
      this.awareness.setLocalState(null);

      this.branchId = this.sandboxHistory.getBranchId();
      this.branches = this.sandboxHistory.getBranches();
      this.mountFreshSandboxYDoc(this.branchId, headFiles);

      this.historyPanel?.updateBranches(this.branches, this.branchId);
      this.broadcastSandboxPresence(false);
      this.historyPanel?.updateActivePeers(this.getSandboxActivePeers());
      void this.historyPanel?.refresh();
      this.syncCapabilitiesUI();
      this.showToast(`Switched to branch "${this.branchId}"`, "info");
      return;
    }
    if (this.mode === "local") {
      void this.switchLocalBranch(nextBranchId, options);
      return;
    }
    try {
      if (options?.keepHistoryOpen || this.historyPanel?.isOpen()) {
        sessionStorage.setItem(HISTORY_KEEP_OPEN_KEY, "1");
      }
    } catch {
      // Ignore storage errors
    }
    if (this.mode === "relay" && this.pageRoute) {
      const prefix =
        nextBranchId && nextBranchId !== "main"
          ? `${this.basePath}/b/${encodeURIComponent(nextBranchId)}`
          : this.basePath;
      window.location.href = `${prefix}/${this.pageRoute}`;
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set("branch", nextBranchId);
    window.location.href = url.toString();
  }

  private async switchLocalBranch(
    nextBranchId: string,
    options?: { keepHistoryOpen?: boolean },
  ): Promise<void> {
    if (!nextBranchId || nextBranchId === this.branchId) return;
    this.closeBlockEditor();
    try {
      if (options?.keepHistoryOpen || this.historyPanel?.isOpen()) {
        sessionStorage.setItem(HISTORY_KEEP_OPEN_KEY, "1");
      }
    } catch {
      // Ignore storage errors
    }
    try {
      const res = await fetch(`${this.basePath}/__prozen/switch-branch`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ branchId: nextBranchId }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Failed to switch branch (${res.status})`);
      }
      const data = (await res.json()) as {
        branchId?: string;
        branches?: RelayBranchInfo[];
        resyncTriggered?: boolean;
      };
      this.exitRevisionPreview();
      this.branchId = data.branchId || nextBranchId;
      if (Array.isArray(data.branches)) {
        this.branches = data.branches;
      }
      this.historyPanel?.updateBranches(this.branches, this.branchId);
      this.syncCapabilitiesUI();
      if (!data.resyncTriggered) {
        try {
          sessionStorage.removeItem(HISTORY_KEEP_OPEN_KEY);
        } catch {
          // Ignore storage errors
        }
        await this.historyPanel?.refresh();
      }
      this.showToast(
        data.resyncTriggered
          ? `Switched to branch "${this.branchId}" (re-syncing preview…)`
          : `Switched to branch "${this.branchId}"`,
        "info",
      );
    } catch (err) {
      // Revert branch dropdown back to the active branch on error (e.g. dirty git working tree)
      this.historyPanel?.updateBranches(this.branches, this.branchId);
      this.showToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  private get isMultiPageProject(): boolean {
    return Boolean(this.manifest?.pages && this.manifest.pages.length > 1);
  }

  private get projectKindLabel(): string {
    if (this.manifest?.projectType === "book") return "Book";
    if (this.manifest?.projectType === "website") return "Site";
    return "Project";
  }

  private syncCapabilitiesUI(): void {
    // Strictly hide Re-sync, Full Render, and local-editor Scroll Sync when not hosting locally
    const multiPage = this.isMultiPageProject;
    const kindLabel = this.projectKindLabel;

    this.resyncBtn.style.display = this.capabilities.canResync ? "" : "none";
    this.resyncProjectBtn.style.display =
      this.capabilities.canResync && multiPage ? "" : "none";
    this.renderBtn.style.display = this.capabilities.canFullRender ? "" : "none";
    this.scrollBtn.style.display = this.supportsLocalEditor() ? "" : "none";

    if (multiPage) {
      this.resyncBtn.textContent = "Re-sync Page";
      this.resyncBtn.title =
        "Re-render only the current page (fast incremental Pass-1 refresh)";
      this.resyncProjectBtn.textContent = `Re-sync ${kindLabel}`;
      this.resyncProjectBtn.title = this.manifest?.configDirty
        ? `_quarto.yml changed — re-render the full ${kindLabel.toLowerCase()} to update navigation & config`
        : `Re-render the full ${kindLabel.toLowerCase()} Pass-1 preview (rebuilds sidebar, cross-page xrefs, and search index)`;
      this.resyncProjectBtn.classList.toggle("warn", Boolean(this.manifest?.configDirty));
      this.renderBtn.textContent = `Render ${kindLabel}`;
      this.renderBtn.title = `Run a real full Quarto render for the entire ${kindLabel.toLowerCase()} (writes final output)`;
    } else {
      this.resyncBtn.textContent = "Re-sync";
      this.resyncBtn.title =
        "Refresh Pass-1 preview & cache (resolves new links, cross-refs, citations, and code outputs)";
      this.resyncProjectBtn.classList.remove("warn");
      this.renderBtn.textContent = "Full Render";
      this.renderBtn.title = "Run a real full Quarto render (writes final output HTML)";
    }

    const canViewHistory =
      this.mode === "relay"
        ? this.capabilities.canViewHistory !== false
        : this.capabilities.canViewHistory === true;
    // History button visible whenever capabilities permit history (relay sessions & local jj/git repos)
    if (canViewHistory) {
      this.ensureHistoryPanel();
      const showBtn = this.manifest !== null || Boolean(this.historyPanel?.isOpen());
      this.historyBtn.style.display = showBtn ? "" : "none";
      this.historyBtn.textContent =
        this.branchId && this.branchId !== "main" && this.branchId !== "working"
          ? `History (${this.branchId})`
          : "History";
      this.historyPanel?.updateCapabilities(this.capabilities);
    } else {
      this.historyBtn.style.display = "none";
      this.historyBtn.classList.remove("active");
      this.historyPanel?.exitPreview();
      this.historyPanel?.close();
    }

    // Comments button visible whenever commenting is permitted or comments exist
    this.updateCommentsBadge();
    this.commentsPanel?.setCapabilities(this.capabilities);

    // Hide Edit config button for read-only viewer/commenter roles on relay
    if (this.mode === "relay" && !this.capabilities.canEdit) {
      this.configBtn.style.display = "none";
      this.configPopoverEl.classList.remove("visible");
      if (this.activeEditor) {
        this.closeBlockEditor();
      }
    } else {
      this.configBtn.style.display = "";
    }
  }

  private updateCommentsBadge(): void {
    const showComments = this.capabilities.canComment || this.totalCommentCount > 0;
    this.commentsBtn.style.display = showComments ? "" : "none";
    this.commentsBtn.textContent =
      this.openCommentCount > 0 ? `Comments (${this.openCommentCount})` : "Comments";
  }

  private findRouteForFile(file: string): string | null {
    const pages = this.manifest?.pages;
    if (!pages || pages.length === 0) return null;
    const direct = pages.find((p) => p.sourceFile === file);
    if (direct) return direct.route;
    const viaInclude = pages.find((p) => p.files.includes(file));
    return viaInclude ? viaInclude.route : null;
  }

  private jumpToFileLine(file: string, line: number): void {
    if (!this.isFileOnActivePage(file)) {
      const route = this.findRouteForFile(file);
      if (route) {
        this.navigateToRoute(route, { file, line });
        return;
      }
    }
    const hosts = Array.from(this.hydrated.regionHosts.values()).filter(
      (h) => h.getAttribute(MARKERS.fileAttr) === file,
    );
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
      bestEl.classList.add("prozen-jump-highlight");
      setTimeout(() => {
        bestEl?.classList.remove("prozen-jump-highlight");
        this.programmaticScroll = false;
      }, 1100);
    }
  }

  private syncConfigPopoverUI(): void {
    const supportsLocalEditor = this.supportsLocalEditor();
    const editModeRow = this.configPopoverEl.querySelector<HTMLElement>(".prozen-edit-mode-row");
    if (editModeRow) {
      editModeRow.style.display = supportsLocalEditor ? "" : "none";
    }

    const browserActive = this.isBrowserEditActive();
    this.configPopoverEl.querySelectorAll<HTMLButtonElement>("[data-mode]").forEach((btn) => {
      const isBrowser = btn.dataset.mode === "browser";
      btn.classList.toggle("active", isBrowser ? browserActive : !browserActive);
      if (isBrowser) {
        btn.disabled = !this.serverBrowserEdit;
      }
    });

    const roNote = this.configPopoverEl.querySelector<HTMLElement>(".prozen-readonly-note")!;
    const canEdit = this.capabilities.canEdit && this.serverBrowserEdit;
    roNote.style.display = canEdit ? "none" : "";
    if (!this.capabilities.canEdit && this.mode === "relay") {
      roNote.textContent = `Signed in as ${this.role} (editing disabled for this role).`;
    }

    const layoutRow = this.configPopoverEl.querySelector<HTMLElement>(".prozen-layout-row")!;
    layoutRow.classList.toggle("disabled", !browserActive);

    this.configPopoverEl.querySelectorAll<HTMLButtonElement>("[data-layout]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.layout === this.prefs.editLayout);
      btn.disabled = !browserActive;
    });

    const nameInput =
      this.configPopoverEl.querySelector<HTMLInputElement>("#prozen-user-name-input");
    if (nameInput && document.activeElement !== nameInput) {
      nameInput.value = this.userIdentity.name;
      nameInput.disabled = false;
    }
    const emailNote =
      this.configPopoverEl.querySelector<HTMLElement>(".prozen-config-email-note");
    if (emailNote) {
      if (this.verifiedUser?.email) {
        emailNote.style.display = "";
        emailNote.textContent = `Signed in as ${this.verifiedUser.email} (label only)`;
      } else {
        emailNote.style.display = "none";
        emailNote.textContent = "";
      }
    }
  }

  private setBrowserEditEnabled(enabled: boolean): void {
    this.prefs.browserEditEnabled = enabled;
    saveUserPrefs(this.prefs);
    if (!enabled && this.activeEditor) {
      this.closeBlockEditor();
    }
    this.applyDomPrefs();
    this.syncConfigPopoverUI();
    this.updatePillUI();
  }

  private setEditLayout(layout: EditLayoutMode): void {
    this.prefs.editLayout = layout;
    saveUserPrefs(this.prefs);
    this.applyDomPrefs();
    this.activeEditor?.setLayout(layout);
    this.syncPreviewCursor();
    this.syncConfigPopoverUI();
    this.updatePillUI();
  }

  private getActivePreviewRoot(): HTMLElement | null {
    const wrapper = document.getElementById(MARKERS.editorSplitId);
    if (!wrapper) return null;
    return wrapper.querySelector<HTMLElement>(".prozen-split-preview");
  }

  private syncPreviewCursor(): void {
    if (!this.activeEditor || this.isPreviewingRevision || this.prefs.editLayout === "source") {
      this.previewCursor.clear();
      return;
    }
    const previewRoot = this.getActivePreviewRoot();
    if (!previewRoot) {
      this.previewCursor.clear();
      return;
    }
    this.previewCursor.sync(previewRoot, this.activeEditor.getCursorSnapshot(), {
      color: this.userIdentity.color,
      allowBareR: Boolean(this.manifest?.knitrInlineR),
    });
  }

  private updatePillUI(errorMsg?: string): void {
    this.dotEl.classList.remove("syncing", "disconnected");

    const peerCount = this.awareness.getStates().size;
    const peerSuffix = peerCount > 1 ? ` · ${peerCount} active` : "";

    if (!this.connected) {
      this.dotEl.classList.add("disconnected");
      this.statusTextEl.textContent = "Disconnected";
      this.resyncBtn.disabled = true;
      this.resyncProjectBtn.disabled = true;
      this.renderBtn.disabled = true;
    } else if (this.syncing) {
      this.dotEl.classList.add("syncing");
      this.statusTextEl.textContent = "Syncing preview…";
      this.resyncBtn.disabled = true;
      this.resyncProjectBtn.disabled = true;
      this.renderBtn.disabled = this.rendering;
    } else if (this.rendering) {
      this.dotEl.classList.add("syncing");
      this.statusTextEl.textContent = "Full rendering…";
      this.resyncBtn.disabled = false;
      this.resyncProjectBtn.disabled = false;
      this.renderBtn.disabled = true;
    } else if (errorMsg) {
      this.dotEl.classList.add("disconnected");
      this.statusTextEl.textContent = "Render error";
      this.pillEl.title = errorMsg;
      this.resyncBtn.disabled = false;
      this.resyncProjectBtn.disabled = false;
      this.renderBtn.disabled = false;
    } else if (this.renderNotice) {
      this.pillEl.title = "";
      this.statusTextEl.textContent = this.renderNotice;
      this.resyncBtn.disabled = false;
      this.resyncProjectBtn.disabled = false;
      this.renderBtn.disabled = false;
    } else {
      this.pillEl.title =
        this.transport === "sse" ? "Connected via HTTP/SSE fallback (proxy-safe)" : "";
      if (this.isPreviewingRevision) {
        this.statusTextEl.textContent = `Previewing history`;
      } else if (this.sandboxStatusLabel) {
        this.statusTextEl.textContent = this.sandboxStatusLabel;
      } else if (this.mode === "relay" && !this.capabilities.canEdit) {
        const roleLabel = this.role === "commenter" ? "Commenter" : "Viewer";
        this.statusTextEl.textContent = `${roleLabel}${peerSuffix}`;
      } else if (this.editors.length > 0) {
        this.statusTextEl.textContent = `Live (${this.editors.join(", ")})${peerSuffix}`;
      } else if (this.isBrowserEditActive()) {
        this.statusTextEl.textContent =
          this.mode === "relay" ? `Shared Edit${peerSuffix}` : `Live Edit${peerSuffix}`;
      } else {
        this.statusTextEl.textContent = `Watching files${peerSuffix}`;
      }
      this.resyncBtn.disabled = false;
      this.resyncProjectBtn.disabled = false;
      this.renderBtn.disabled = false;
    }

    // Update config button label
    if (this.isBrowserEditActive()) {
      const layoutLabel =
        this.prefs.editLayout === "source"
          ? "MD"
          : this.prefs.editLayout === "split-vertical"
            ? "V-Split"
            : "H-Split";
      this.configBtn.textContent = `Edit: ${layoutLabel} ⚙`;
      this.configBtn.classList.add("active");
    } else {
      this.configBtn.textContent = "Preview ⚙";
      this.configBtn.classList.remove("active");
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

  private resolveCaretPointFromEvent(ev: MouseEvent, container: Element): DomBoundaryPoint | null {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && sel.anchorNode && container.contains(sel.anchorNode)) {
      return { node: sel.anchorNode, offset: sel.anchorOffset };
    }
    if (ev.clientX !== 0 || ev.clientY !== 0) {
      const docAny = document as Document & {
        caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
        caretRangeFromPoint?: (x: number, y: number) => Range | null;
      };
      if (typeof docAny.caretPositionFromPoint === "function") {
        const pos = docAny.caretPositionFromPoint(ev.clientX, ev.clientY);
        if (pos?.offsetNode && container.contains(pos.offsetNode)) {
          return { node: pos.offsetNode, offset: pos.offset };
        }
      }
      if (typeof docAny.caretRangeFromPoint === "function") {
        const range = docAny.caretRangeFromPoint(ev.clientX, ev.clientY);
        if (range?.startContainer && container.contains(range.startContainer)) {
          return { node: range.startContainer, offset: range.startOffset };
        }
      }
    }
    return null;
  }

  private syncSelectionFromPreviewClick(ev: MouseEvent, target: Element): boolean {
    if (!this.activeEditor || this.prefs.editLayout === "source") return false;
    const previewRoot = this.getActivePreviewRoot();
    if (!previewRoot || !previewRoot.contains(target)) return false;

    const point = this.resolveCaretPointFromEvent(ev, previewRoot);
    const resolved = resolveMarkdownSelectionFromPreview(
      previewRoot,
      this.activeEditor.getCursorSnapshot(),
      { anchor: point, fallbackTarget: target },
      {
        allowBareR: Boolean(this.manifest?.knitrInlineR),
        knownCitations: this.manifest?.citations,
      },
    );
    if (resolved) {
      this.activeEditor.setSelection(resolved.anchor, resolved.head, { fromPreview: true });
    }
    this.activeEditor.focus({ preventScroll: true, sync: true });
    return true;
  }

  private mountBlockEditing(): void {
    // Reactive drag-selection sync: dragging across plain text inside the active rendered preview
    // selects the matching Markdown slice in CodeMirror so typing replaces it directly.
    // Note: ProzenCommentsPanel's mouseup listener runs first so "+ Comment" stays visible until
    // the user starts typing replacement text (which hides it via onDocEdit).
    document.addEventListener("mouseup", (ev) => {
      if (!this.crdtSynced || this.isPreviewingRevision || !this.activeEditor) return;
      if (!this.isBrowserEditActive() || this.prefs.editLayout === "source") return;
      if (ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.altKey) return;

      const previewRoot = this.getActivePreviewRoot();
      if (!previewRoot) return;

      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        return;
      }
      if (sel.toString().trim().length === 0) return;

      const domRange = sel.getRangeAt(0);
      if (
        !previewRoot.contains(domRange.startContainer) ||
        !previewRoot.contains(domRange.endContainer)
      ) {
        return;
      }

      const startPt: DomBoundaryPoint = {
        node: domRange.startContainer,
        offset: domRange.startOffset,
      };
      const endPt: DomBoundaryPoint = {
        node: domRange.endContainer,
        offset: domRange.endOffset,
      };
      const isBackward =
        sel.anchorNode === domRange.endContainer &&
        sel.anchorOffset === domRange.endOffset &&
        sel.focusNode === domRange.startContainer &&
        sel.focusOffset === domRange.startOffset;

      const resolved = resolveMarkdownSelectionFromPreview(
        previewRoot,
        this.activeEditor.getCursorSnapshot(),
        {
          anchor: isBackward ? endPt : startPt,
          focus: isBackward ? startPt : endPt,
          fallbackTarget: ev.target as Element | null,
        },
        {
          allowBareR: Boolean(this.manifest?.knitrInlineR),
          knownCitations: this.manifest?.citations,
        },
      );
      if (!resolved) return;

      this.suppressNextPreviewClick = true;
      setTimeout(() => {
        this.suppressNextPreviewClick = false;
      }, 0);

      // Preserve the "+ Comment" button for this preview drag selection before focusing CodeMirror
      // (it will automatically disappear as soon as the user types replacement text via onDocEdit).
      this.commentsPanel.captureSelectionForComment(ev);

      this.activeEditor.setSelection(resolved.anchor, resolved.head, { fromPreview: true });
      this.activeEditor.focus({ preventScroll: true, sync: true });
    });

    document.addEventListener("click", (ev) => {
      if (!this.crdtSynced || this.isPreviewingRevision) return;
      const canEdit = this.isBrowserEditActive();
      const commenterMode = !canEdit && this.mode === "relay" && this.capabilities.canComment;
      if (!canEdit && !commenterMode) return;
      if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.altKey) {
        return;
      }

      const target = ev.target as Element | null;
      if (!target) return;

      if (this.suppressNextPreviewClick && target.closest(".prozen-split-preview")) {
        this.suppressNextPreviewClick = false;
        return;
      }

      // Ignore clicks inside Prozen chrome, drawers, comment bubbles/popovers, CM6 tooltips, active editor, or frozen code cells
      if (
        target.closest(
          `.prozen-pill, .prozen-config-popover, .prozen-popover, .prozen-drawer, .prozen-preview-banner, .prozen-graph-tooltip, .prozen-selection-comment-btn, .prozen-comment-bubble, .prozen-comment-popover, .prozen-comment-markers-layer, .cm-tooltip, #${MARKERS.editorSlotId}, .prozen-cell-wrapper`,
        )
      ) {
        return;
      }

      // Preserve normal interaction with links, buttons, controls, and disclosure toggles
      if (
        target.closest("a, button, input, select, textarea, label, summary, [role='button']")
      ) {
        return;
      }

      // Do not hijack text selection drags
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
        return;
      }

      // Clicking inside the active rendered preview moves the CodeMirror cursor to the matching
      // Markdown offset (or snaps safely to the start of equations/atoms/formatted spans) without
      // scrolling the viewport back to the Markdown box.
      if (this.activeEditor && target.closest(".prozen-split-preview")) {
        this.syncSelectionFromPreviewClick(ev, target);
        return;
      }

      const editable = target.closest<HTMLElement>(`[${MARKERS.editableAttr}="true"]`);
      if (!editable) {
        if (this.activeEditor) {
          this.closeBlockEditor();
        }
        return;
      }

      const file = editable.getAttribute(MARKERS.fileAttr);
      const startLine = Number(editable.getAttribute(MARKERS.lineAttr));
      const endLine = Number(editable.getAttribute(MARKERS.lineEndAttr));
      if (!file || !Number.isFinite(startLine) || !Number.isFinite(endLine)) {
        return;
      }

      // For commenter role, clicking a prose block opens the anchored comment composer
      if (commenterMode) {
        this.commentsPanel.startCommentOnBlock(file, startLine, endLine, editable.textContent ?? "");
        return;
      }

      // Clicking the rendered preview directly below the currently open editor in Split mode
      // syncs the cursor to the clicked position and keeps focus in CodeMirror without scrolling.
      if (
        this.activeEditor &&
        editable.getAttribute(MARKERS.editingTargetAttr) === "true"
      ) {
        this.syncSelectionFromPreviewClick(ev, target);
        return;
      }

      // Resolve the clicked position inside the newly opened block so the cursor starts right there
      let initialCursor: number | undefined;
      const yText = getFilesMap(this.ydoc).get(file);
      if (yText) {
        const point = this.resolveCaretPointFromEvent(ev, editable);
        if (point || target !== editable) {
          const fullText = yText.toString();
          const { startOffset, endOffset } = lineRangeToOffsets(fullText, startLine, endLine);
          const initialSlice = fullText.slice(startOffset, endOffset);
          const resolved = resolveMarkdownOffsetInBlock(editable, initialSlice, point, null, {
            allowBareR: Boolean(this.manifest?.knitrInlineR),
            knownCitations: this.manifest?.citations,
            fallbackTarget: target,
          });
          if (resolved) {
            initialCursor = resolved.anchor;
          }
        }
      }

      this.openBlockEditor(file, startLine, endLine, initialCursor, {
        preventScroll: initialCursor !== undefined,
      });
    });
  }

  private openBlockEditor(
    file: string,
    startLine: number,
    endLine: number,
    initialCursor?: "start" | "end" | number,
    focusOptions?: { preventScroll?: boolean; skipFocus?: boolean },
  ): void {
    const yText = getFilesMap(this.ydoc).get(file);
    if (!yText) return;

    // Close existing editor cleanly (re-rendering its previous file if switching files)
    if (this.activeEditor) {
      const prevFile = this.activeEditFile;
      this.activeEditor.destroy();
      this.activeEditor = null;
      this.activeEditFile = null;
      this.hydrated.activeEditorSlot = null;
      if (prevFile && prevFile !== file) {
        const prevYText = getFilesMap(this.ydoc).get(prevFile);
        if (prevYText) {
          this.patchFile(prevFile, prevYText.toString());
        }
      }
    }

    const editor = new ProzenBlockEditor({
      doc: this.ydoc,
      awareness: this.awareness,
      file,
      yText,
      startLine,
      endLine,
      layout: this.prefs.editLayout,
      allowBareR: Boolean(this.manifest?.knitrInlineR),
      getManifest: () => this.manifest,
      user: this.userIdentity,
      initialCursor,
      onRangeChange: () => {
        // Live range shifts are reflected directly via getRange() during patchFile()
      },
      onCursorChange: () => this.syncPreviewCursor(),
      onDocEdit: () => {
        // Hide any floating "+ Comment" button as soon as the user types replacement text
        this.commentsPanel.hideSelectionButton();
      },
      onToggleLayout: (next) => this.setEditLayout(next),
      onClose: () => this.closeBlockEditor(),
      onNavigateSibling: (dir) => this.navigateSiblingBlock(dir),
    });

    this.activeEditor = editor;
    this.activeEditFile = file;
    this.hydrated.activeEditorSlot = editor.rootEl;

    // Morph the target file immediately with activeEdit set so the editor mounts into
    // its permanent `#prozen-active-editor-slot` parent before focusing (zero focus loss!).
    this.patchFile(file, yText.toString());
    if (focusOptions?.skipFocus) {
      this.syncPreviewCursor();
    } else {
      editor.focus({ preventScroll: focusOptions?.preventScroll });
    }
  }

  private closeBlockEditor(): void {
    this.previewCursor.clear();
    this.commentsPanel.hideSelectionButton();
    if (!this.activeEditor) return;
    const prevFile = this.activeEditFile;
    this.activeEditor.destroy();
    this.activeEditor = null;
    this.activeEditFile = null;
    this.hydrated.activeEditorSlot = null;

    if (prevFile) {
      const yText = getFilesMap(this.ydoc).get(prevFile);
      if (yText) {
        this.patchFile(prevFile, yText.toString());
      }
    }
    this.renderRemotePresence();
  }

  private navigateSiblingBlock(direction: "prev" | "next"): void {
    if (!this.activeEditor || !this.activeEditFile) return;
    const range = this.activeEditor.getRange();

    const allBlocks = Array.from(
      document.querySelectorAll<HTMLElement>(`[${MARKERS.editableAttr}="true"]`),
    ).filter((el) => !el.closest(".prozen-cell-wrapper"));

    if (allBlocks.length === 0) return;

    // Locate the current editing block(s) in document order
    let firstIdx = -1;
    let lastIdx = -1;
    for (let i = 0; i < allBlocks.length; i++) {
      const el = allBlocks[i]!;
      if (el.getAttribute(MARKERS.editingTargetAttr) === "true") {
        if (firstIdx === -1) firstIdx = i;
        lastIdx = i;
      }
    }

    // Fallback by file + line comparison if edited block is currently empty
    if (firstIdx === -1) {
      for (let i = 0; i < allBlocks.length; i++) {
        const el = allBlocks[i]!;
        if (el.getAttribute(MARKERS.fileAttr) === this.activeEditFile) {
          const line = Number(el.getAttribute(MARKERS.lineAttr));
          if (line >= range.startLine) {
            firstIdx = i;
            lastIdx = i - 1;
            break;
          }
        }
      }
    }

    const targetIdx = direction === "prev" ? firstIdx - 1 : lastIdx + 1;
    if (targetIdx < 0 || targetIdx >= allBlocks.length) return;

    const target = allBlocks[targetIdx]!;
    const file = target.getAttribute(MARKERS.fileAttr);
    const startLine = Number(target.getAttribute(MARKERS.lineAttr));
    const endLine = Number(target.getAttribute(MARKERS.lineEndAttr));
    if (!file || !Number.isFinite(startLine) || !Number.isFinite(endLine)) return;

    this.openBlockEditor(file, startLine, endLine, direction === "prev" ? "end" : "start");
  }

  private publishBaseAwareness(): void {
    const prev = (this.awareness.getLocalState() ?? {}) as ProzenAwarenessState;
    this.awareness.setLocalState({
      ...prev,
      user: this.userIdentity,
      page: this.pageRoute ?? prev.page,
    });
  }

  private renderRemotePresence(): void {
    // Clear previous remote badges
    document.querySelectorAll(".prozen-peer-badge").forEach((el) => el.remove());
    document.querySelectorAll<HTMLElement>("[data-prozen-peer-editing]").forEach((el) => {
      el.removeAttribute("data-prozen-peer-editing");
      el.style.removeProperty("--prozen-peer-color");
    });

    const localId = this.awareness.clientID;
    const remotePeers: Array<{
      name: string;
      email?: string;
      color: string;
      page?: string;
      editing?: { file: string; startLine: number; page?: string };
    }> = [];

    for (const [clientId, rawState] of this.awareness.getStates().entries()) {
      if (clientId === localId) continue;
      const st = rawState as ProzenAwarenessState | undefined;
      const color = st?.user?.color || "#8b5cf6";
      const name = st?.user?.name || "Collaborator";
      const email = st?.user?.email;
      const editing = st?.editing;
      const peerPage = editing?.page ?? st?.page;
      remotePeers.push({
        name,
        email,
        color,
        page: peerPage,
        editing: editing
          ? { file: editing.file, startLine: editing.startLine, page: editing.page ?? peerPage }
          : undefined,
      });
      if (!editing || !this.isFileOnActivePage(editing.file)) continue;

      // Find matching prose block element for that peer
      const candidates = Array.from(
        document.querySelectorAll<HTMLElement>(`[${MARKERS.editableAttr}="true"]`),
      ).filter((el) => el.getAttribute(MARKERS.fileAttr) === editing.file);
      let best: HTMLElement | null = null;
      let bestDist = Infinity;
      for (const el of candidates) {
        const line = Number(el.getAttribute(MARKERS.lineAttr));
        if (!Number.isFinite(line)) continue;
        const dist = Math.abs(line - editing.startLine);
        if (dist < bestDist) {
          bestDist = dist;
          best = el;
        }
      }

      if (best && bestDist <= 5) {
        best.setAttribute("data-prozen-peer-editing", name);
        best.style.setProperty("--prozen-peer-color", color);

        const badge = document.createElement("span");
        badge.className = "prozen-peer-badge";
        badge.style.backgroundColor = color;
        badge.textContent = `${name} editing`;
        best.appendChild(badge);
      }
    }

    // Render compact presence avatars in the status pill (click-to-jump to peer's block)
    this.peersEl.innerHTML = "";
    if (remotePeers.length === 0) {
      this.peersEl.style.display = "none";
    } else {
      this.peersEl.style.display = "";
      for (const p of remotePeers.slice(0, 5)) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "prozen-peer-avatar";
        chip.style.backgroundColor = p.color;
        chip.textContent = (p.name.trim()[0] || "?").toUpperCase();
        const onOtherPage = Boolean(p.page && this.pageRoute && p.page !== this.pageRoute);
        chip.title = p.editing
          ? `${p.name}${p.email ? ` (${p.email})` : ""} — editing ${p.editing.file}:${p.editing.startLine}${onOtherPage ? ` on ${p.page}` : ""} (click to jump)`
          : onOtherPage
            ? `${p.name}${p.email ? ` (${p.email})` : ""} — viewing ${p.page} (click to jump)`
            : `${p.name}${p.email ? ` (${p.email})` : ""} — viewing`;
        if (p.editing) {
          const targetEdit = p.editing;
          chip.addEventListener("click", () => {
            if (targetEdit.page && this.pageRoute && targetEdit.page !== this.pageRoute) {
              this.navigateToRoute(targetEdit.page, {
                file: targetEdit.file,
                line: targetEdit.startLine,
              });
            } else {
              this.jumpToFileLine(targetEdit.file, targetEdit.startLine);
            }
          });
        } else if (onOtherPage && p.page) {
          const targetPage = p.page;
          chip.addEventListener("click", () => {
            this.navigateToRoute(targetPage);
          });
        }
        this.peersEl.appendChild(chip);
      }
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

  private endpointUrl(path: string, extraQuery?: Record<string, string>): string {
    const params = new URLSearchParams();
    if (this.mode === "relay" && this.branchId) {
      params.set("branch", this.branchId);
    }
    if (this.pageRoute && (path === "/__prozen/ws" || path === "/__prozen/events")) {
      params.set("page", this.pageRoute);
    }
    if (extraQuery) {
      for (const [k, v] of Object.entries(extraQuery)) {
        params.set(k, v);
      }
    }
    const qs = params.toString();
    return `${this.basePath}${path}${qs ? `?${qs}` : ""}`;
  }

  private sendCommand(
    msg: { type: "resync_request"; page?: string; fullProject?: boolean } | { type: "render_request" },
    httpFallbackPath: string,
  ): void {
    if (this.transport === "ws" && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    } else if (this.transport === "sse" && this.sseClientId !== null) {
      const id = this.sseClientId;
      void fetch(this.endpointUrl("/__prozen/sync", { clientId: String(id) }), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(msg),
      });
    } else {
      const hasBody = msg.type === "resync_request" && (msg.page || msg.fullProject);
      void fetch(httpFallbackPath, {
        method: "POST",
        ...(hasBody
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ page: msg.page, fullProject: msg.fullProject }),
            }
          : {}),
      });
    }
  }

  private sendBinary(frame: Uint8Array): void {
    if (this.sandboxChannel) {
      try {
        this.sandboxChannel.postMessage({
          __prozenSandboxCrdt: {
            branchId: this.branchId,
            frame,
          },
        });
      } catch {
        // Ignore BroadcastChannel closed errors
      }
      return;
    }
    if (this.transport === "ws" && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(frame);
      return;
    }
    if (this.transport === "sse" && this.sseClientId !== null) {
      const id = this.sseClientId;
      const body = frame.slice();
      this.sseSendChain = this.sseSendChain
        .then(async () => {
          if (this.transport !== "sse" || this.sseClientId !== id) return;
          const res = await fetch(this.endpointUrl("/__prozen/sync", { clientId: String(id) }), {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body,
          });
          if (res.status === 410 && this.transport === "sse" && this.sseClientId === id) {
            // Server recycled SSE session — reconnect cleanly
            this.connectSse();
          }
        })
        .catch(() => {
          // Transient network error; SSE auto-reconnect will re-sync Yjs state vectors
        });
    }
  }

  private clearWsFallbackTimer(): void {
    if (this.wsFallbackTimer !== null) {
      clearTimeout(this.wsFallbackTimer);
      this.wsFallbackTimer = null;
    }
  }

  private connect(): void {
    this.clearWsFallbackTimer();
    if (this.es) {
      this.es.close();
      this.es = null;
      this.sseClientId = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${proto}//${location.host}${this.endpointUrl("/__prozen/ws")}`);
    } catch {
      this.connectSse();
      return;
    }

    ws.binaryType = "arraybuffer";
    this.ws = ws;
    let fellBackToSse = false;

    const triggerSseFallback = () => {
      if (fellBackToSse || this.ws !== ws) return;
      fellBackToSse = true;
      this.clearWsFallbackTimer();
      this.ws = null;
      try {
        ws.close();
      } catch {
        // Ignore
      }
      this.connectSse();
    };

    // If WebSocket handshake stalls (e.g. HTTP/2 proxy / Tailscale Serve RFC 8441),
    // automatically switch to HTTP/2-native SSE + POST so CRDT sync works seamlessly.
    if (!this.wsEverConnected) {
      this.wsFallbackTimer = setTimeout(() => {
        if (!this.wsEverConnected && this.ws === ws) {
          triggerSseFallback();
        }
      }, WS_FALLBACK_TIMEOUT_MS);
    }

    ws.addEventListener("open", () => {
      if (this.ws !== ws || fellBackToSse) return;
      this.transport = "ws";
      this.connected = true;
      this.reconnectDelayMs = 300;
      ws.send(
        JSON.stringify({
          type: "hello",
          role: "browser",
          crdt: true,
          page: this.pageRoute ?? undefined,
        }),
      );
      this.updatePillUI();
    });

    ws.addEventListener("message", (ev) => {
      if (this.ws !== ws || fellBackToSse) return;
      if (typeof ev.data === "string") {
        try {
          const msg = JSON.parse(ev.data) as ServerToClientMessage;
          if (msg.type === "connected") {
            this.wsEverConnected = true;
            this.clearWsFallbackTimer();
          }
          this.handleMessage(msg);
        } catch {
          // Ignore malformed messages
        }
      } else if (ev.data instanceof ArrayBuffer) {
        this.handleBinaryMessage(new Uint8Array(ev.data));
      } else if (typeof Blob !== "undefined" && ev.data instanceof Blob) {
        void ev.data.arrayBuffer().then((buf) => {
          this.handleBinaryMessage(new Uint8Array(buf));
        });
      }
    });

    ws.addEventListener("error", () => {
      if (this.ws !== ws || fellBackToSse) return;
      if (!this.wsEverConnected) {
        triggerSseFallback();
      }
    });

    ws.addEventListener("close", () => {
      if (this.ws !== ws || fellBackToSse) return;
      this.clearWsFallbackTimer();
      this.ws = null;
      if (!this.wsEverConnected) {
        triggerSseFallback();
        return;
      }
      this.transport = "none";
      this.connected = false;
      this.updatePillUI();
      setTimeout(() => this.connect(), this.reconnectDelayMs);
      this.reconnectDelayMs = Math.min(1500, Math.round(this.reconnectDelayMs * 1.5));
    });
  }

  private connectSse(): void {
    this.clearWsFallbackTimer();
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    if (this.es) {
      this.es.close();
      this.es = null;
    }

    if (typeof EventSource === "undefined") {
      this.connected = false;
      this.updatePillUI();
      return;
    }

    const es = new EventSource(this.endpointUrl("/__prozen/events"));
    this.es = es;
    this.transport = "sse";

    es.addEventListener("session", (ev) => {
      if (this.es !== es) return;
      try {
        const parsed = JSON.parse((ev as MessageEvent).data as string) as { clientId?: number };
        if (typeof parsed.clientId === "number") {
          this.sseClientId = parsed.clientId;
          this.transport = "sse";
          this.connected = true;
          this.reconnectDelayMs = 300;
          this.updatePillUI();
        }
      } catch {
        // Ignore malformed session event
      }
    });

    es.addEventListener("json", (ev) => {
      if (this.es !== es) return;
      try {
        const msg = JSON.parse((ev as MessageEvent).data as string) as ServerToClientMessage;
        this.handleMessage(msg);
      } catch {
        // Ignore malformed JSON event
      }
    });

    es.addEventListener("bin", (ev) => {
      if (this.es !== es) return;
      try {
        const bytes = base64ToBytes((ev as MessageEvent).data as string);
        this.handleBinaryMessage(bytes);
      } catch {
        // Ignore malformed binary event
      }
    });

    es.addEventListener("error", () => {
      if (this.es !== es) return;
      this.connected = false;
      this.sseClientId = null;
      this.updatePillUI();
    });
  }

  private handleBinaryMessage(data: Uint8Array): void {
    if (data.byteLength === 0) return;
    try {
      const decoder = decoding.createDecoder(data);
      const msgType = decoding.readVarUint(decoder);

      if (msgType === CRDT_MSG_SYNC) {
        const replyEncoder = encoding.createEncoder();
        encoding.writeVarUint(replyEncoder, CRDT_MSG_SYNC);
        const syncMsgType = syncProtocol.readSyncMessage(
          decoder,
          replyEncoder,
          this.ydoc,
          REMOTE_WS_ORIGIN,
        );
        if (encoding.length(replyEncoder) > 1) {
          this.sendBinary(encoding.toUint8Array(replyEncoder));
        }
        if (syncMsgType === syncProtocol.messageYjsSyncStep1 && this.sandboxChannel) {
          // Reply with our own Awareness so newly opened sibling panes/tabs see us immediately
          this.sendBinary(encodeAwarenessUpdateFrame(this.awareness, [this.awareness.clientID]));
        }
        if (syncMsgType === syncProtocol.messageYjsSyncStep2 && !this.crdtSynced) {
          this.onInitialCrdtSynced();
        }
      } else if (msgType === CRDT_MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(decoder);
        awarenessProtocol.applyAwarenessUpdate(this.awareness, update, REMOTE_WS_ORIGIN);
      }
    } catch (err) {
      console.error("[prozen] CRDT sync error:", err);
    }
  }

  public handleMessage(msg: ServerToClientMessage): void {
    switch (msg.type) {
      case "connected": {
        const prev = this.manifest;
        this.manifest = msg.manifest;
        this.syncing = msg.syncing;
        this.rendering = Boolean(msg.rendering);
        this.editors = msg.editors;
        this.serverBrowserEdit = msg.browserEdit !== false;
        if (msg.mode === "relay" || msg.mode === "local") {
          this.mode = msg.mode;
        }
        if (msg.role) {
          this.role = msg.role;
        }
        // Keep verified email locked for access control while allowing a customizable display label!
        if (msg.user?.email) {
          this.verifiedUser = msg.user;
          const localSaved = loadVerifiedDisplayName(msg.user.email);
          this.verifiedCustomName = localSaved;
          if (localSaved && localSaved !== msg.user.name && this.mode === "relay") {
            this.scheduleProfileSync(localSaved);
          }
        } else {
          this.verifiedUser = null;
          this.verifiedCustomName = null;
        }
        if (msg.branchId) {
          this.branchId = msg.branchId;
        }
        if (Array.isArray(msg.branches)) {
          this.branches = msg.branches;
        }
        this.capabilities =
          msg.capabilities ?? defaultCapabilitiesForMode(this.mode, this.serverBrowserEdit);

        // If reconnecting after a server restart with a fresh Pass-1 render or different document,
        // reload the existing tab in place while preserving scroll position.
        if (
          prev &&
          (prev.renderedAt !== msg.manifest.renderedAt ||
            prev.rootFile !== msg.manifest.rootFile ||
            prev.docDir !== msg.manifest.docDir)
        ) {
          try {
            sessionStorage.setItem(this.scrollStorageKey, String(window.scrollY));
          } catch {
            // Ignore storage errors
          }
          location.reload();
          return;
        }
        if (msg.manifest.pageRoute && !this.pageRoute) {
          this.pageRoute = normalizePageRoute(msg.manifest.pageRoute);
        }

        if (Array.isArray(msg.staleFiles)) {
          for (const f of msg.staleFiles) {
            this.staleFiles.add(f);
          }
        }

        this.applyDomPrefs();
        this.syncCapabilitiesUI();
        this.syncConfigPopoverUI();
        this.historyPanel?.syncIdentityUI();
        this.commentsPanel?.syncIdentityUI();
        this.commentsPanel?.setMultiPage(
          Boolean(msg.manifest.pages && msg.manifest.pages.length > 1),
        );
        this.publishBaseAwareness();
        if (this.branches.length > 0) {
          this.historyPanel?.updateBranches(this.branches, this.branchId);
        }
        if (Array.isArray(msg.activePeers)) {
          this.historyPanel?.updateActivePeers(msg.activePeers);
        }

        // Request full CRDT state sync from server now that manifest & staleFiles are ready
        if (msg.crdt) {
          this.sendBinary(encodeSyncStep1Frame(this.ydoc));
          this.sendBinary(encodeAwarenessUpdateFrame(this.awareness, [this.awareness.clientID]));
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
      case "navigate": {
        if (this.scrollSyncEnabled) {
          this.navigateToRoute(msg.route, { file: msg.file, line: msg.line });
        }
        break;
      }
      case "project_config_changed": {
        if (this.manifest) {
          this.manifest.configDirty = true;
        }
        const label = this.isMultiPageProject ? `Re-sync ${this.projectKindLabel}` : "Re-sync";
        this.showToast(`${msg.file} changed — click ${label} to rebuild navigation`, "warn");
        this.syncCapabilitiesUI();
        this.updatePillUI();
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
        // For incremental single-page resyncs, skip reloading tabs viewing unrelated pages
        if (msg.page && this.pageRoute && normalizePageRoute(msg.page) !== this.pageRoute) {
          this.updatePillUI();
          break;
        }
        try {
          sessionStorage.setItem(this.scrollStorageKey, String(window.scrollY));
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
      case "prose_rejected": {
        const prefix = msg.file ? `${msg.file}: ` : "";
        this.showToast(`Edit reverted — ${prefix}${msg.reason}`, "warn");
        break;
      }
      case "history_updated": {
        this.branches = msg.branches;
        this.historyPanel?.updateBranches(msg.branches, this.branchId);
        this.syncCapabilitiesUI();
        break;
      }
      case "branch_presence": {
        this.historyPanel?.updateActivePeers(msg.activePeers);
        break;
      }
    }
  }

  private patchFile(file: string, content: string, cursorLine?: number): void {
    if (!this.manifest) return;
    if (!this.isFileOnActivePage(file)) return;
    this.morphedFiles.add(file);

    const { chunks } = splitByIncludes(content, true);
    const rawProseChunks = chunks.filter((c) => c.type === "prose");

    // Merge any trailing newly-split chunks (e.g. a newly typed heading) into the preceding
    // hydrated region host so edited prose and the active editor never vanish before Re-sync.
    const mergedChunks: Array<{
      regionId: string;
      content: string;
      startLine: number;
      endLine: number;
    }> = [];

    for (const chunk of rawProseChunks) {
      const regionId = makeRegionId(file, chunk.chunkIndex);
      if (this.hydrated.regionHosts.has(regionId) || mergedChunks.length === 0) {
        mergedChunks.push({
          regionId,
          content: chunk.content,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
        });
      } else {
        const prev = mergedChunks[mergedChunks.length - 1]!;
        const gapLines = Math.max(1, chunk.startLine - prev.endLine);
        prev.content += "\n".repeat(gapLines) + chunk.content;
        prev.endLine = chunk.endLine;
      }
    }

    const cellOccurrences = new Map<string, number>();
    const inlineOccurrences = new Map<string, number>();
    const liveCellIds = new Set<string>(this.hydrated.cellCache.get(file)?.keys() ?? []);

    let activeEdit: ActiveEditRange | null = null;
    if (this.activeEditor && this.activeEditFile === file) {
      const range = this.activeEditor.getRange();
      activeEdit = {
        file,
        startLine: range.startLine,
        endLine: range.endLine,
        isEmpty: range.isEmpty,
      };
    }

    const fileReasons: string[] = [];

    // Strip any synced preview cursor caret before morphing so Idiomorph sees a clean DOM
    if (this.activeEditFile === file) {
      this.previewCursor.clear();
    }

    for (const chunk of mergedChunks) {
      const result = renderQuartoChunk(this.md, chunk.content, {
        manifest: this.manifest,
        file,
        lineOffset: chunk.startLine,
        lineEnd: chunk.endLine,
        cellOccurrences,
        inlineOccurrences,
        liveCellIds,
        activeEdit,
        unsyncedCount: 0,
        unsyncedReasons: [],
      });

      fileReasons.push(...result.unsyncedReasons);
      morphRegion(this.hydrated, file, chunk.regionId, result.html, {
        onEditorSlotRestored: () => {
          this.activeEditor?.focus({ preventScroll: true });
        },
      });
    }

    this.unsyncedByFile.set(file, fileReasons);
    this.updatePillUI();
    this.tocSync.scheduleSync();
    this.commentsPanel.refreshMarkers();
    if (this.activeEditFile === file) {
      this.syncPreviewCursor();
    }

    if (typeof cursorLine === "number") {
      this.scrollToLine(file, cursorLine);
    }
  }

  private scrollToLine(file: string, line: number): void {
    if (!this.scrollSyncEnabled) return;
    if (this.activeEditor) return; // Don't hijack scroll while typing in the browser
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

  private snapshotCurrentFiles(): Record<string, string> {
    const out: Record<string, string> = {};
    const filesMap = getFilesMap(this.ydoc);
    for (const [relFile, yText] of filesMap.entries()) {
      out[relFile] = yText.toString();
    }
    return out;
  }

  private replaceSandboxFiles(files: Record<string, string>): void {
    if (this.activeEditor) {
      this.closeBlockEditor();
    }
    const filesMap = getFilesMap(this.ydoc);
    this.ydoc.transact(() => {
      for (const [relFile, content] of Object.entries(files)) {
        let yText = filesMap.get(relFile);
        if (!yText) {
          yText = new Y.Text();
          filesMap.set(relFile, yText);
        }
        if (yText.length > 0) {
          yText.delete(0, yText.length);
        }
        yText.insert(0, content);
      }
    }, LOCAL_EDIT_ORIGIN);
    this.commentsPanel.refreshMarkers();
  }

  private getSelfSandboxPresence(): RelayBranchPeerPresence {
    return {
      id: this.sandboxPeerId,
      branchId: this.branchId,
      name: this.userIdentity.name,
      color: this.userIdentity.color,
      email: this.userIdentity.email,
      role: "editor",
    };
  }

  private broadcastSandboxPresence(requestReply: boolean): void {
    const self = this.getSelfSandboxPresence();
    this.sandboxPeers.set(self.id, self);
    if (!this.sandboxChannel) return;
    try {
      this.sandboxChannel.postMessage({
        __prozenSandboxPresence: self,
        requestReply,
      });
    } catch {
      // Ignore closed BroadcastChannel
    }
  }

  private getSandboxActivePeers(): RelayBranchPeerPresence[] {
    const self = this.getSelfSandboxPresence();
    this.sandboxPeers.set(self.id, self);
    return Array.from(this.sandboxPeers.values());
  }

  private mountFreshSandboxYDoc(branchId: string, fallbackFiles: Record<string, string>): void {
    if (this.activeEditor) {
      this.closeBlockEditor();
    }
    this.commentsPanel?.destroy();
    this.ydoc.destroy();

    this.ydoc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.ydoc);
    this.observedYTexts = new WeakSet<Y.Text>();
    this.crdtSynced = false;

    this.setupCrdtListeners();
    this.mountCollaborationPanels();
    this.commentsPanel.setCapabilities(this.capabilities);

    const savedState = this.sandboxBranchStates.get(branchId);
    if (savedState) {
      Y.applyUpdate(this.ydoc, savedState, REMOTE_WS_ORIGIN);
    } else {
      // Seed initial file contents using a deterministic clientID (1) so multiple sandbox
      // tabs/iframes on the same branch share identical Lamport IDs and never duplicate text.
      const seedDoc = new Y.Doc();
      seedDoc.clientID = 1;
      const seedFiles = getFilesMap(seedDoc);
      for (const relFile of Object.keys(fallbackFiles).sort()) {
        const yText = new Y.Text();
        yText.insert(0, fallbackFiles[relFile] ?? "");
        seedFiles.set(relFile, yText);
      }
      Y.applyUpdate(this.ydoc, Y.encodeStateAsUpdate(seedDoc), REMOTE_WS_ORIGIN);
      seedDoc.destroy();
    }

    for (const relFile of getFilesMap(this.ydoc).keys()) {
      this.staleFiles.add(relFile);
    }

    this.publishBaseAwareness();
    this.onInitialCrdtSynced();

    if (this.sandboxChannel) {
      this.sendBinary(encodeSyncStep1Frame(this.ydoc));
      this.sendBinary(encodeAwarenessUpdateFrame(this.awareness, [this.awareness.clientID]));
    }
  }

  private handleBackgroundSandboxBranchCrdt(branchId: string, bytes: Uint8Array): void {
    const saved = this.sandboxBranchStates.get(branchId);
    if (!saved || bytes.byteLength === 0 || !this.sandboxChannel) return;
    try {
      const decoder = decoding.createDecoder(bytes);
      const msgType = decoding.readVarUint(decoder);
      if (msgType !== CRDT_MSG_SYNC) return;

      const tempDoc = new Y.Doc();
      Y.applyUpdate(tempDoc, saved, REMOTE_WS_ORIGIN);

      const replyEncoder = encoding.createEncoder();
      encoding.writeVarUint(replyEncoder, CRDT_MSG_SYNC);
      syncProtocol.readSyncMessage(decoder, replyEncoder, tempDoc, REMOTE_WS_ORIGIN);

      // Persist any incoming edits for that background branch
      this.sandboxBranchStates.set(branchId, Y.encodeStateAsUpdate(tempDoc));
      tempDoc.destroy();

      if (encoding.length(replyEncoder) > 1) {
        this.sandboxChannel.postMessage({
          __prozenSandboxCrdt: {
            branchId,
            frame: encoding.toUint8Array(replyEncoder),
          },
        });
      }
    } catch {
      // Ignore malformed background sync frame
    }
  }

  public bootLocalSandbox(config: LocalSandboxConfig): void {
    this.connected = true;
    this.sandboxStatusLabel = config.statusLabel ?? "Live Sandbox";
    this.scrollBtn.style.display = "none";
    this.sandboxBranchStates.clear();
    this.sandboxPeers.clear();

    if (config.userName) {
      this.prefs = { ...this.prefs, userName: config.userName };
    }
    if (config.userColor) {
      this.prefs = { ...this.prefs, userColor: config.userColor };
    }
    if (config.initialLayout) {
      this.prefs = { ...this.prefs, editLayout: config.initialLayout };
      this.applyDomPrefs();
    }

    const hasHistory = Boolean(config.history && config.history.revisions.length > 0);
    if (hasHistory && config.history) {
      this.sandboxHistory = new SandboxHistoryStore(config.history);
      this.branchId = this.sandboxHistory.getBranchId();
      this.branches = this.sandboxHistory.getBranches();
    }

    this.handleMessage({
      type: "connected",
      manifest: config.manifest,
      syncing: false,
      rendering: false,
      editors: [],
      browserEdit: true,
      crdt: false,
      mode: hasHistory ? "relay" : "local",
      branchId: this.branchId,
      branches: this.branches,
      capabilities: {
        canEdit: true,
        canComment: true,
        commentLevel: "moderate",
        canResync: false,
        canFullRender: false,
        canCheckpoint: hasHistory,
        canRollback: hasHistory,
        canViewHistory: hasHistory,
        canViewAllBranches: hasHistory,
        canBranch: hasHistory,
      },
    });

    if (config.broadcastChannel && typeof BroadcastChannel !== "undefined") {
      const channel = new BroadcastChannel(config.broadcastChannel);
      this.sandboxChannel = channel;
      channel.addEventListener("message", (ev) => {
        const data = ev.data;
        if (!data || typeof data !== "object") return;

        if ("__prozenSandboxCrdt" in data) {
          const msg = (
            data as { __prozenSandboxCrdt: { branchId: string; frame: Uint8Array | ArrayBuffer } }
          ).__prozenSandboxCrdt;
          const bytes =
            msg.frame instanceof Uint8Array ? msg.frame : new Uint8Array(msg.frame);
          if (msg.branchId !== this.branchId) {
            // Keep background branches synced (e.g. Alice edited alt-intro earlier, returned to main,
            // and Bob later switches to alt-intro and requests SyncStep1).
            this.handleBackgroundSandboxBranchCrdt(msg.branchId, bytes);
            return;
          }
          this.handleBinaryMessage(bytes);
          return;
        }

        if ("__prozenSandboxPresence" in data) {
          const payload = data as {
            __prozenSandboxPresence: RelayBranchPeerPresence;
            requestReply?: boolean;
          };
          const peer = payload.__prozenSandboxPresence;
          if (peer?.id) {
            this.sandboxPeers.set(peer.id, peer);
            this.historyPanel?.updateActivePeers(this.getSandboxActivePeers());
            if (payload.requestReply) {
              this.broadcastSandboxPresence(false);
            }
          }
          return;
        }

        if ("__prozenSandboxPresenceLeave" in data) {
          const leavingId = (data as { __prozenSandboxPresenceLeave: string })
            .__prozenSandboxPresenceLeave;
          if (leavingId && this.sandboxPeers.delete(leavingId)) {
            this.historyPanel?.updateActivePeers(this.getSandboxActivePeers());
          }
          return;
        }

        if ("__prozenSandboxHistory" in data && this.sandboxHistory) {
          this.sandboxHistory.mergeRemoteWireState(
            (data as { __prozenSandboxHistory: SandboxHistoryWireState }).__prozenSandboxHistory,
          );
          this.branches = this.sandboxHistory.getBranches();
          this.historyPanel?.updateBranches(this.branches, this.branchId);
          if (this.historyPanel?.isOpen()) {
            void this.historyPanel.refresh();
          }
          return;
        }

        if ("__prozenSandboxReset" in data) {
          this.resetLocalSandbox(
            (data as { __prozenSandboxReset: Record<string, string> }).__prozenSandboxReset,
            false,
          );
        }
      });

      window.addEventListener("beforeunload", () => {
        this.awareness.setLocalState(null);
        try {
          channel.postMessage({ __prozenSandboxPresenceLeave: this.sandboxPeerId });
        } catch {
          // Ignore
        }
        channel.close();
      });
    }

    this.mountFreshSandboxYDoc(this.branchId, config.files);
    this.broadcastSandboxPresence(true);
    this.historyPanel?.updateActivePeers(this.getSandboxActivePeers());
  }

  public resetLocalSandbox(files: Record<string, string>, broadcast = true): void {
    if (this.activeEditor) {
      this.closeBlockEditor();
    }
    this.exitRevisionPreview();
    this.sandboxBranchStates.clear();
    if (this.sandboxHistory) {
      this.sandboxHistory.reset();
      this.branchId = this.sandboxHistory.getBranchId();
      this.branches = this.sandboxHistory.getBranches();
      this.historyPanel?.updateBranches(this.branches, this.branchId);
      if (this.historyPanel?.isOpen()) {
        void this.historyPanel.refresh();
      }
      this.syncCapabilitiesUI();
    }
    this.mountFreshSandboxYDoc(this.branchId, files);
    this.broadcastSandboxPresence(false);
    this.historyPanel?.updateActivePeers(this.getSandboxActivePeers());
    if (broadcast && this.sandboxChannel) {
      try {
        this.sandboxChannel.postMessage({ __prozenSandboxReset: files });
      } catch {
        // Ignore closed BroadcastChannel
      }
    }
    this.commentsPanel.refreshMarkers();
    this.updateCommentsBadge();
  }

  public sandboxOpenBlock(
    file: string,
    startLine: number,
    endLine: number,
    initialCursor?: "start" | "end" | number,
  ): boolean {
    const yText = getFilesMap(this.ydoc).get(file);
    if (!yText) return false;
    this.openBlockEditor(file, startLine, endLine, initialCursor, {
      preventScroll: true,
      skipFocus: true,
    });
    return Boolean(this.activeEditor);
  }

  public sandboxCloseBlock(): void {
    this.closeBlockEditor();
  }

  public sandboxGetEditor(): ProzenBlockEditor | null {
    return this.activeEditor;
  }

  public sandboxSetLayout(layout: EditLayoutMode): void {
    this.prefs.editLayout = layout;
    this.applyDomPrefs();
    this.activeEditor?.setLayout(layout);
    this.syncPreviewCursor();
    this.syncConfigPopoverUI();
    this.updatePillUI();
  }

  public sandboxAddComment(quote: string, body: string, file?: string): string | null {
    const targetFile = file || this.manifest?.rootFile;
    if (!targetFile) return null;
    const yText = getFilesMap(this.ydoc).get(targetFile);
    if (!yText) return null;
    const text = yText.toString();
    const startOffset = text.indexOf(quote);
    if (startOffset < 0) return null;
    const created = addAnchoredComment(this.ydoc, {
      file: targetFile,
      startOffset,
      endOffset: startOffset + quote.length,
      exactQuote: quote,
      body,
      author: this.userIdentity,
    });
    if (!created) return null;
    this.commentsPanel.refreshMarkers();
    this.updateCommentsBadge();
    return created.id;
  }

  public sandboxToggleComments(open: boolean): void {
    if (open) {
      this.historyPanel?.close();
      this.historyBtn.classList.remove("active");
      this.commentsPanel.open();
      this.commentsBtn.classList.add("active");
    } else {
      this.commentsPanel.close();
      this.commentsBtn.classList.remove("active");
    }
  }

  public sandboxToggleHistory(open: boolean, view?: "timeline" | "graph"): void {
    if (!this.historyPanel) return;
    if (open) {
      this.commentsPanel.close();
      this.commentsBtn.classList.remove("active");
      if (view) {
        this.historyPanel.setViewMode(view);
      }
      this.historyPanel.open();
      this.historyBtn.classList.add("active");
    } else {
      this.historyPanel.close();
      this.historyBtn.classList.remove("active");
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

if (
  typeof window !== "undefined" &&
  typeof document !== "undefined" &&
  !(globalThis as { __PROZEN_NO_AUTOBOOT__?: boolean }).__PROZEN_NO_AUTOBOOT__
) {
  const boot = () => {
    const sandboxCfg = (globalThis as { __PROZEN_SANDBOX__?: LocalSandboxConfig })
      .__PROZEN_SANDBOX__;
    if (sandboxCfg) {
      const client = new ProzenClient({ autoConnect: false });
      client.bootLocalSandbox(sandboxCfg);
      (globalThis as { __PROZEN_SANDBOX_CLIENT__?: ProzenClient }).__PROZEN_SANDBOX_CLIENT__ =
        client;
      return;
    }
    new ProzenClient();
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
}
