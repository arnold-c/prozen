/**
 * Versioned wire contracts shared across the CLI server, browser client,
 * Lua filter sidecar, and editor plugins.
 */

export const MANIFEST_VERSION = 1 as const;

export const MARKERS = {
  regionStartPrefix: "prozen:region-start",
  regionEndPrefix: "prozen:region-end",
  cellStartPrefix: "prozen:cell-start",
  cellEndPrefix: "prozen:cell-end",
  inlineClass: "prozen-inline",
  inlineHashAttr: "data-prozen-hash",
  cellSlotClass: "prozen-cell-slot",
  cellIdAttr: "data-prozen-cell-id",
  lineAttr: "data-prozen-line",
  lineEndAttr: "data-prozen-line-end",
  fileAttr: "data-prozen-file",
  regionAttr: "data-prozen-region",
  editableAttr: "data-prozen-editable",
  editingTargetAttr: "data-prozen-editing-target",
  editorSlotId: "prozen-active-editor-slot",
  editorSplitId: "prozen-active-split-wrapper",
} as const;

/** Binary WebSocket frame prefixes for Yjs CRDT transport over `/__prozen/ws`. */
export const CRDT_MSG_SYNC = 0 as const;
export const CRDT_MSG_AWARENESS = 1 as const;

/**
 * Per-user display layout while editing a prose block in the browser:
 * - `"split"`: horizontal split (Markdown editor above live rendered preview)
 * - `"split-vertical"`: vertical split (Markdown editor beside live rendered preview)
 * - `"source"`: Markdown editor only (rendered preview block hidden while editing)
 */
export type EditLayoutMode = "split" | "split-vertical" | "source";

export interface ProzenUserIdentity {
  name: string;
  color: string;
  email?: string;
}

export type SessionRole = "host" | "editor" | "commenter" | "viewer";

/**
 * Granular commenting privilege level:
 * - `"none"`: Read-only view of comments (cannot create, reply, resolve, or delete).
 * - `"own"`: Can create comments, reply to threads, and resolve/reopen or delete own comments.
 * - `"resolve"`: Everything in `"own"` plus resolve/reopen any comment thread.
 * - `"moderate"`: Everything in `"resolve"` plus delete any comment thread.
 */
export type CommentPermissionLevel = "none" | "own" | "resolve" | "moderate";

/**
 * Branch visibility scope for a collaborator:
 * - `"main"`: Only the `"main"` branch is visible and accessible.
 * - `"all"`: All branches in the session are visible and accessible.
 * - `string[]`: Explicit allowlist of branch IDs.
 */
export type BranchAccessScope = "main" | "all" | string[];

/**
 * Per-collaborator privilege overrides keyed by lowercase email in `SessionAccessPolicy`.
 * Configures history visibility, branch scope, and comment action granularity without
 * ever relaxing prose-only security or admin route isolation.
 */
export interface CollaboratorPermissionOverride {
  canViewHistory?: boolean;
  branches?: BranchAccessScope;
  commentLevel?: CommentPermissionLevel;
}

export interface SessionCapabilities {
  canEdit: boolean;
  canComment: boolean;
  canResync: boolean;
  canFullRender: boolean;
  canCheckpoint: boolean;
  canRollback: boolean;
  canBranch: boolean;
  /** Whether the actor may inspect revision history and unified diffs */
  canViewHistory?: boolean;
  /** True when the actor can view all branches (equivalent to `allowedBranches === "all"`) */
  canViewAllBranches?: boolean;
  /** Enforced branch scope (`"main"`, `"all"`, or explicit list of branch IDs) */
  allowedBranches?: BranchAccessScope;
  /** Granular comment permission level enforced by both relay and client UI */
  commentLevel?: CommentPermissionLevel;
  /** True when the actor may resolve/reopen other collaborators' comment threads */
  canResolveAnyComment?: boolean;
  /** True when the actor may delete other collaborators' comment threads */
  canDeleteAnyComment?: boolean;
}

export function normalizeBranchScope(
  scope: BranchAccessScope | undefined,
  fallback: BranchAccessScope = "main",
): BranchAccessScope {
  if (scope === undefined) return fallback;
  if (scope === "main" || scope === "all") return scope;
  if (Array.isArray(scope)) {
    const cleaned = Array.from(
      new Set(scope.map((b) => String(b).trim()).filter(Boolean)),
    );
    if (cleaned.includes("*")) return "all";
    if (cleaned.length === 0) return fallback;
    if (cleaned.length === 1 && cleaned[0] === "main") return "main";
    return cleaned;
  }
  return fallback;
}

export function isBranchAllowedForCapabilities(
  branchId: string,
  capabilities: SessionCapabilities,
): boolean {
  const scope = capabilities.allowedBranches;
  if (!scope || scope === "all") return true;
  if (scope === "main") return branchId === "main";
  return scope.includes(branchId);
}

export function defaultBranchForCapabilities(
  capabilities: SessionCapabilities,
  availableBranchIds?: string[],
): string {
  if (isBranchAllowedForCapabilities("main", capabilities)) return "main";
  const scope = capabilities.allowedBranches;
  if (Array.isArray(scope) && scope.length > 0) {
    if (availableBranchIds && availableBranchIds.length > 0) {
      const match = scope.find((id) => availableBranchIds.includes(id));
      if (match) return match;
    }
    return scope[0]!;
  }
  return "main";
}

export function effectiveCommentLevel(capabilities: SessionCapabilities): CommentPermissionLevel {
  if (capabilities.commentLevel) return capabilities.commentLevel;
  if (!capabilities.canComment) return "none";
  if (capabilities.canDeleteAnyComment) return "moderate";
  if (capabilities.canResolveAnyComment) return "resolve";
  return capabilities.canEdit ? "moderate" : "own";
}

export type RevisionKind = "publish" | "auto" | "named" | "rollback" | "branch" | "working";

export interface RevisionDiffStats {
  filesChanged: number;
  linesAdded: number;
  linesRemoved: number;
}

export interface WorkingCopyDiffSummary {
  branchId: string;
  parentId: string;
  stats: RevisionDiffStats;
  changedFiles: string[];
  authors: string[];
}

export interface RelayRevisionSummary {
  id: string;
  parentId: string | null;
  branchId: string;
  pass1VersionId: string;
  kind: RevisionKind;
  authors: string[];
  message: string;
  stats: RevisionDiffStats;
  restoredFrom?: string | null;
  createdAt: string;
}

export interface RelayBranchInfo {
  id: string;
  name: string;
  baseRevisionId: string;
  headRevisionId: string;
  pass1VersionId: string;
  createdBy: string;
  createdAt: string;
  status: "active" | "archived";
}

export interface RelayBranchPeerPresence {
  id: string;
  branchId: string;
  name: string;
  email?: string;
  color: string;
  role: SessionRole;
  /** Active page route for multi-page website/book sessions (e.g. "chapters/01-intro.html") */
  page?: string;
  editing?: {
    file: string;
    startLine: number;
    endLine: number;
    page?: string;
  };
}

export interface RelayHistoryPayload {
  sessionId: string;
  rootFile: string;
  branches: RelayBranchInfo[];
  revisions: RelayRevisionSummary[];
  /** Live collaborators currently connected/editing across all branches of this session */
  activePeers?: RelayBranchPeerPresence[];
  /** Optional cosmetic display-name labels keyed by lowercase verified email (never affects access control) */
  displayNames?: Record<string, string>;
  /** Live uncommitted working-copy diff summaries keyed by branchId (only branches with pending edits) */
  workingCopy?: Record<string, WorkingCopyDiffSummary>;
}

export interface RelayRevisionDetail {
  revision: RelayRevisionSummary;
  files: Record<string, string>;
  diffs: Array<{
    file: string;
    added: number;
    removed: number;
    unifiedDiff: string;
  }>;
}

export interface PullExportRevisionEntry {
  id: string;
  parentId: string | null;
  branchId: string;
  kind: RevisionKind;
  message: string;
  authors: string[];
  createdAt: string;
  restoredFrom?: string | null;
  fileHashes: Record<string, string>;
}

export interface ProzenCommentReply {
  id: string;
  author: ProzenUserIdentity;
  body: string;
  createdAt: string;
}

/**
 * Anchored comment thread stored inside the shared session Y.Doc (`comments` Y.Array).
 * `startRel` / `endRel` are encoded Y.RelativePositions into `files.get(file)`.
 */
export interface ProzenCommentAnchor {
  id: string;
  file: string;
  startRel: number[];
  endRel: number[];
  exactQuote: string;
  author: ProzenUserIdentity;
  createdAt: string;
  body: string;
  resolved?: boolean;
  replies?: ProzenCommentReply[];
}

/**
 * Presence metadata stored per connected user in Yjs Awareness.
 * Relative positions are encoded as `number[]` for JSON compatibility.
 */
export interface ProzenAwarenessEditing {
  file: string;
  startLine: number;
  endLine: number;
  page?: string;
  startRel?: number[];
  endRel?: number[];
  anchorRel?: number[];
  headRel?: number[];
}

export interface ProzenAwarenessState {
  user?: ProzenUserIdentity;
  /** Active page route in multi-page website/book projects */
  page?: string;
  editing?: ProzenAwarenessEditing | null;
}

export type QuartoProjectType = "default" | "website" | "book" | "manuscript";

export interface PageRouteInfo {
  /** Normalized route path relative to site output root (e.g. "index.html", "chapters/01-intro.html") */
  route: string;
  /** POSIX path of the root .qmd file relative to projectDir */
  sourceFile: string;
  /** Optional human-readable page/chapter title */
  title?: string;
  /** All .qmd files (root + includes) rendered on this page, relative to projectDir */
  files: string[];
}

/**
 * Normalize a URL pathname or relative route into a canonical POSIX route key
 * relative to the site root (no leading slash, directory URLs map to `.../index.html`).
 */
export function normalizePageRoute(rawPath: string): string {
  const withoutQuery = rawPath.split(/[?#]/)[0] ?? "";
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    // Keep raw if malformed percent-encoding
  }
  const normalized = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return "index.html";
  if (normalized.endsWith("/")) return `${normalized}index.html`;
  return normalized;
}

export interface RegionInfo {
  regionId: string;
  chunkIndex: number;
  startLine: number;
  endLine: number;
  sectionIds: string[];
}

export interface CellInfo {
  id: string;
  file: string;
  hash: string;
  occurrence: number;
  lang: string;
}

export interface InlineInfo {
  hash: string;
  html: string;
  source: string;
}

export interface XrefInfo {
  id: string;
  type: "fig" | "tbl" | "eq" | "sec" | "lst" | "thm" | "lem" | "cor" | "prp" | "cnj" | "def" | "exm" | "exr" | "other";
  label: string;
  number?: string;
  href: string;
  title?: string;
  file?: string;
}

export interface AnchorInfo {
  id: string;
  label?: string;
  tag?: string;
  file?: string;
}

export interface CitationInfo {
  key: string;
  inline: string;
  paren: string;
  href: string;
  hoverHtml: string;
  title?: string;
  fromBibOnly?: boolean;
}

export interface PreviewManifest {
  version: typeof MANIFEST_VERSION;
  rootFile: string;
  projectDir: string;
  docDir: string;
  renderedAt: string;
  watchedFiles: string[];
  /** Present for multi-page Quarto website/book projects */
  projectType?: QuartoProjectType;
  /** Normalized route of the currently viewed page in multi-page projects (e.g. "chapters/01-intro.html") */
  pageRoute?: string;
  /** Complete ordered page index for multi-page website/book projects */
  pages?: PageRouteInfo[];
  /** True when `_quarto.yml` changed on disk since Pass 1 */
  configDirty?: boolean;
  /** Relative POSIX path (from docDir, or projectDir in project mode) -> ordered prose regions belonging to that file */
  regions: Record<string, RegionInfo[]>;
  /** True when the document uses knitr (enables bare `` `r expr` `` inline R syntax) */
  knitrInlineR?: boolean;
  /** Cell ID (scoped per file) -> metadata */
  cells: Record<string, CellInfo>;
  /** Inline ID (i_<hash>) -> evaluated HTML + original expression */
  inlines: Record<string, InlineInfo>;
  /** Cross-ref target ID (e.g., fig-cases, eq-1, sec-fit) -> label info */
  xrefs: Record<string, XrefInfo>;
  /** Custom HTML / non-xref anchor target ID -> metadata */
  anchors?: Record<string, AnchorInfo>;
  /** Citation key (without @) -> rendered citation info */
  citations: Record<string, CitationInfo>;
}

/** Sidecar JSON optionally emitted by quarto/prozen-filter.lua during Pass 1 */
export interface LuaFilterSidecar {
  sections: Array<{
    id: string;
    title: string;
    level: number;
    file?: string;
    region?: string;
  }>;
  equations: Array<{
    id: string;
    number?: string;
  }>;
}

export interface RelaySessionIndexEntry {
  sessionId: string;
  rootFile: string;
  title?: string;
  revoked: boolean;
  expiresAt?: string | null;
  branchCount?: number;
  updatedAt: string;
}

/** Discovery lockfile stored in $XDG_RUNTIME_DIR/prozen/sessions.json (or ~/.cache/prozen/sessions.json) */
export interface SessionEntry {
  port: number;
  pid: number;
  rootFile: string;
  docDir: string;
  projectDir: string;
  watchedFiles: string[];
  startedAt: string;
}

export interface SessionsLockfile {
  version: 1;
  sessions: Record<string, SessionEntry>;
}

// --- WebSocket Messages ---

export type ClientToServerMessage =
  | { type: "hello"; role: "editor" | "browser"; editor?: string; crdt?: boolean; page?: string }
  | { type: "buffer_update"; file: string; content: string; cursorLine?: number }
  | { type: "cursor_move"; file: string; line: number }
  | { type: "resync_request"; page?: string; fullProject?: boolean }
  | { type: "render_request" };

export type ServerToClientMessage =
  | {
      type: "connected";
      manifest: PreviewManifest;
      syncing: boolean;
      rendering?: boolean;
      editors: string[];
      browserEdit?: boolean;
      crdt?: boolean;
      staleFiles?: string[];
      /** "local" (dev server) or "relay" (remote hosted collaboration session) */
      mode?: "local" | "relay";
      role?: SessionRole;
      user?: { name: string; email?: string };
      sessionId?: string;
      branchId?: string;
      branches?: RelayBranchInfo[];
      activePeers?: RelayBranchPeerPresence[];
      capabilities?: SessionCapabilities;
    }
  | { type: "patch_file"; file: string; content: string; cursorLine?: number; source: "editor" | "watcher" }
  | { type: "scroll_to"; file: string; line: number }
  | { type: "navigate"; route: string; file?: string; line?: number }
  | { type: "project_config_changed"; file: string }
  | { type: "sync_started" }
  | { type: "sync_complete"; manifest: PreviewManifest; pass1VersionId?: string; page?: string }
  | { type: "sync_error"; message: string }
  | { type: "render_started" }
  | { type: "render_complete"; durationMs: number }
  | { type: "render_error"; message: string }
  | { type: "css_reload"; file: string }
  | { type: "citations_update"; citations: Record<string, CitationInfo> }
  | { type: "editor_status"; editors: string[] }
  | { type: "prose_rejected"; file?: string; reason: string }
  | { type: "history_updated"; branches: RelayBranchInfo[]; latestRevision?: RelayRevisionSummary }
  | { type: "branch_presence"; activePeers: RelayBranchPeerPresence[] };
