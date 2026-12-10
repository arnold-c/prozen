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
  fileAttr: "data-prozen-file",
  regionAttr: "data-prozen-region",
} as const;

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
}

export interface CitationInfo {
  key: string;
  inline: string;
  paren: string;
  href: string;
  hoverHtml: string;
  fromBibOnly?: boolean;
}

export interface PreviewManifest {
  version: typeof MANIFEST_VERSION;
  rootFile: string;
  projectDir: string;
  docDir: string;
  renderedAt: string;
  watchedFiles: string[];
  /** Relative POSIX path (from docDir) -> ordered prose regions belonging to that file */
  regions: Record<string, RegionInfo[]>;
  /** True when the document uses knitr (enables bare `` `r expr` `` inline R syntax) */
  knitrInlineR?: boolean;
  /** Cell ID (scoped per file) -> metadata */
  cells: Record<string, CellInfo>;
  /** Inline ID (i_<hash>) -> evaluated HTML + original expression */
  inlines: Record<string, InlineInfo>;
  /** Cross-ref target ID (e.g., fig-cases, eq-1, sec-fit) -> label info */
  xrefs: Record<string, XrefInfo>;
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
  | { type: "hello"; role: "editor" | "browser"; editor?: string }
  | { type: "buffer_update"; file: string; content: string; cursorLine?: number }
  | { type: "cursor_move"; file: string; line: number }
  | { type: "resync_request" }
  | { type: "render_request" };

export type ServerToClientMessage =
  | {
      type: "connected";
      manifest: PreviewManifest;
      syncing: boolean;
      rendering?: boolean;
      editors: string[];
    }
  | { type: "patch_file"; file: string; content: string; cursorLine?: number; source: "editor" | "watcher" }
  | { type: "scroll_to"; file: string; line: number }
  | { type: "sync_started" }
  | { type: "sync_complete"; manifest: PreviewManifest }
  | { type: "sync_error"; message: string }
  | { type: "render_started" }
  | { type: "render_complete"; durationMs: number }
  | { type: "render_error"; message: string }
  | { type: "css_reload"; file: string }
  | { type: "citations_update"; citations: Record<string, CitationInfo> }
  | { type: "editor_status"; editors: string[] };
