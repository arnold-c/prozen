import {
  type PreviewManifest,
  type ProzenAwarenessState,
  type ProzenCommentAnchor,
  type ProzenUserIdentity,
  type PullExportRevisionEntry,
  type RelayBranchInfo,
  type RelayHistoryPayload,
  type RelayRevisionDetail,
  type RelayRevisionSummary,
  type RelaySessionIndexEntry,
  type RevisionDiffStats,
  type RevisionKind,
  type SessionCapabilities,
  type WorkingCopyDiffSummary,
  CRDT_MSG_AWARENESS,
  CRDT_MSG_SYNC,
  CRDT_SCHEMA_VERSION,
  Y,
  applyTextDiffToYText,
  awarenessProtocol,
  computeFileDiffStats,
  computeUnifiedDiff,
  decoding,
  effectiveCommentLevel,
  encodeAwarenessUpdateFrame,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encoding,
  getCommentsArray,
  getFilesMap,
  getMetaMap,
  getOrCreateFileText,
  isBranchAllowedForCapabilities,
  listAnchoredComments,
  normalizeLineEndings,
  normalizePageRoute,
  sha256,
  shortHash,
  syncProtocol,
  threeWayMergeText,
  validateProseOnlyFiles,
} from "@prozen/shared";
import type { AuthenticatedActor, SessionAccessPolicy } from "./auth.ts";
import type { RelaySqlStorage } from "./storage.ts";

export interface AssetReference {
  sha256: string;
  contentType: string;
}

export interface RelayPageRecord {
  htmlKey: string;
  manifest: PreviewManifest;
}

export interface PublishInitialInput {
  sessionId: string;
  rootFile: string;
  title?: string;
  htmlKey: string;
  assets: Record<string, AssetReference>;
  manifest: PreviewManifest;
  /** Optional multi-page route table for Quarto websites & books (`route` -> `{ htmlKey, manifest }`) */
  pages?: Record<string, RelayPageRecord>;
  defaultRoute?: string;
  files: Record<string, string>;
  accessPolicy: SessionAccessPolicy;
  author?: string;
  message?: string;
}

export interface PublishUpdateConflict {
  branchId: string;
  file: string;
  conflictCount: number;
}

export interface PublishUpdateInput {
  htmlKey: string;
  assets: Record<string, AssetReference>;
  manifest: PreviewManifest;
  /** Optional multi-page route table for Quarto websites & books */
  pages?: Record<string, RelayPageRecord>;
  defaultRoute?: string;
  files: Record<string, string>;
  title?: string;
  author?: string;
  message?: string;
  /** Target branch (default "main") */
  branchId?: string;
  /** Also update `pass1_version_id` on all other active branches so every branch sees updated figures/tables */
  updateAllBranches?: boolean;
  /**
   * When true, overwrite remote `.qmd` prose on the target branch (or all updated branches
   * when `overwriteAllBranches` is also true) with the host's local `.qmd` files instead of
   * preserving conflicting/diverged branch prose. Any unsaved branch edits are auto-checkpointed
   * first so revision history stays non-destructive.
   */
  overwriteProse?: boolean;
  /** When `overwriteProse` is true, overwrite all updated branches instead of only `branchId` (default: false) */
  overwriteAllBranches?: boolean;
}

export interface PublishUpdateResult {
  pass1VersionId: string;
  revision: RelayRevisionSummary;
  updatedBranches: string[];
  overwrittenBranches: string[];
  removedFiles: Array<{ branchId: string; files: string[] }>;
  conflicts: PublishUpdateConflict[];
  staleFilesByBranch: Record<string, string[]>;
}

export interface Pass1VersionRecord {
  id: string;
  htmlKey: string;
  assets: Record<string, AssetReference>;
  manifest: PreviewManifest;
  pages?: Record<string, RelayPageRecord>;
  defaultRoute?: string;
  baseHashes: Record<string, string>;
  createdAt: string;
}

/**
 * Resolve a requested route against a Pass-1 version (handling both single-doc
 * and multi-page website/book bundles, plus clean directory URLs).
 */
export function resolvePass1Page(
  pass1: Pass1VersionRecord,
  rawRoute?: string,
): { route: string; htmlKey: string; manifest: PreviewManifest; isMultiPage: boolean } | null {
  const pages = pass1.pages;
  if (!pages || Object.keys(pages).length === 0) {
    if (!rawRoute || rawRoute === "/" || rawRoute === "index.html") {
      return {
        route: pass1.manifest.pageRoute ?? "index.html",
        htmlKey: pass1.htmlKey,
        manifest: pass1.manifest,
        isMultiPage: false,
      };
    }
    return null;
  }

  const defaultRoute = pass1.defaultRoute
    ? normalizePageRoute(pass1.defaultRoute)
    : "index.html" in pages
      ? "index.html"
      : Object.keys(pages)[0]!;

  if (!rawRoute || rawRoute === "/") {
    const def = pages[defaultRoute];
    return def ? { route: defaultRoute, htmlKey: def.htmlKey, manifest: def.manifest, isMultiPage: true } : null;
  }

  const norm = normalizePageRoute(rawRoute);
  if (norm in pages) {
    const p = pages[norm]!;
    return { route: norm, htmlKey: p.htmlKey, manifest: p.manifest, isMultiPage: true };
  }
  const dirIndex = `${norm}/index.html`;
  if (dirIndex in pages) {
    const p = pages[dirIndex]!;
    return { route: dirIndex, htmlKey: p.htmlKey, manifest: p.manifest, isMultiPage: true };
  }
  const withHtml = `${norm}.html`;
  if (!norm.includes(".") && withHtml in pages) {
    const p = pages[withHtml]!;
    return { route: withHtml, htmlKey: p.htmlKey, manifest: p.manifest, isMultiPage: true };
  }
  return null;
}

export interface PullExportResult {
  sessionId: string;
  rootFile: string;
  branchId: string;
  revisionId: string;
  pass1VersionId: string;
  knitrInlineR: boolean;
  baseFiles: Record<string, string>;
  currentFiles: Record<string, string>;
  authors: string[];
  revisions: RelayRevisionSummary[];
  comments: ProzenCommentAnchor[];
  /** Deduplicated content-addressed file blobs (`sha256` -> file text) referenced by `revisionChain` */
  blobs?: Record<string, string>;
  /** Ordered topological revision chain (with per-revision `fileHashes`) for multi-commit local replay */
  revisionChain?: PullExportRevisionEntry[];
}

export interface BinaryApplyResult {
  ok: boolean;
  mutatedFiles?: boolean;
  mutatedComments?: boolean;
  mutatedAwareness?: boolean;
  rejected?: { file?: string; reason: string };
}

interface BranchRuntime {
  branchId: string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  clientAwarenessIds: Map<unknown, Set<number>>;
  pendingAuthors: Set<string>;
  dirty: boolean;
}

interface BroadcastCallbacks {
  onBroadcastBinary: (branchId: string, frame: Uint8Array, excludeSender?: unknown) => void;
  onBranchDirty?: (branchId: string) => void;
}

const ORIGIN_SYSTEM = Symbol("prozen:relay:system");

interface ClientOrigin {
  kind: "client";
  sender: unknown;
}

function isClientOrigin(origin: unknown): origin is ClientOrigin {
  return typeof origin === "object" && origin !== null && (origin as ClientOrigin).kind === "client";
}

function toUint8Array(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  if (Array.isArray(raw)) {
    return new Uint8Array(raw as number[]);
  }
  return new Uint8Array(0);
}

function makeShortId(prefix: string): string {
  const rand = new Uint8Array(5);
  crypto.getRandomValues(rand);
  let hex = "";
  for (const b of rand) hex += b.toString(16).padStart(2, "0");
  return `${prefix}_${hex}`;
}

function slugifyBranchName(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "branch";
}

function extractFilesFromYDoc(doc: Y.Doc): Record<string, string> {
  const filesMap = getFilesMap(doc);
  const out: Record<string, string> = {};
  for (const [relFile, yText] of filesMap.entries()) {
    out[relFile] = normalizeLineEndings(yText.toString());
  }
  return out;
}

function hashFilesMap(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [file, content] of Object.entries(files)) {
    out[file] = sha256(normalizeLineEndings(content));
  }
  return out;
}

function computeSnapshotStats(
  prevFiles: Record<string, string>,
  nextFiles: Record<string, string>,
): RevisionDiffStats {
  const allFiles = new Set([...Object.keys(prevFiles), ...Object.keys(nextFiles)]);
  let filesChanged = 0;
  let linesAdded = 0;
  let linesRemoved = 0;

  for (const file of allFiles) {
    const prev = prevFiles[file] ?? "";
    const next = nextFiles[file] ?? "";
    if (normalizeLineEndings(prev) === normalizeLineEndings(next)) continue;
    const st = computeFileDiffStats(prev, next);
    if (st.changed) {
      filesChanged++;
      linesAdded += st.added;
      linesRemoved += st.removed;
    }
  }

  return { filesChanged, linesAdded, linesRemoved };
}

function isCommentAuthorOwnedByActor(
  author: ProzenUserIdentity | undefined,
  actor: AuthenticatedActor,
): boolean {
  if (actor.email) {
    const actorEmail = actor.email.trim().toLowerCase();
    const authorEmail = author?.email?.trim().toLowerCase();
    return Boolean(authorEmail && authorEmail === actorEmail);
  }
  // Anonymous capability-token users never own comments authored by verified email accounts
  return !author?.email;
}

function checkAuthorEmailSpoof(
  author: ProzenUserIdentity | undefined,
  actor: AuthenticatedActor,
): string | null {
  if (!actor.email || !author?.email) return null;
  if (author.email.trim().toLowerCase() !== actor.email.trim().toLowerCase()) {
    return "Cannot author a comment or reply as another collaborator's email";
  }
  return null;
}

/**
 * Validate every comment-level change between `prevComments` and `nextComments` against
 * `actor`'s granular `commentLevel` (`none` | `own` | `resolve` | `moderate`).
 */
export function validateCommentMutation(
  prevComments: ProzenCommentAnchor[],
  nextComments: ProzenCommentAnchor[],
  actor: AuthenticatedActor,
): { ok: true } | { ok: false; reason: string } {
  const level = effectiveCommentLevel(actor.capabilities);
  if (level === "none" || !actor.capabilities.canComment) {
    return { ok: false, reason: `Role '${actor.role}' cannot modify comments` };
  }

  const prevById = new Map(prevComments.map((c) => [c.id, c]));
  const nextById = new Map(nextComments.map((c) => [c.id, c]));

  // 1. Newly created comments
  for (const nextC of nextComments) {
    if (prevById.has(nextC.id)) continue;
    const spoof = checkAuthorEmailSpoof(nextC.author, actor);
    if (spoof) return { ok: false, reason: spoof };
    for (const r of nextC.replies ?? []) {
      const rSpoof = checkAuthorEmailSpoof(r.author, actor);
      if (rSpoof) return { ok: false, reason: rSpoof };
    }
  }

  // 2. Deleted comments
  for (const prevC of prevComments) {
    if (nextById.has(prevC.id)) continue;
    if (level !== "moderate" && !isCommentAuthorOwnedByActor(prevC.author, actor)) {
      return {
        ok: false,
        reason: `Comment privilege '${level}' only allows deleting your own comments`,
      };
    }
  }

  // 3. Modified existing comments (body/metadata, resolved flag, replies)
  for (const prevC of prevComments) {
    const nextC = nextById.get(prevC.id);
    if (!nextC) continue;

    const coreChanged =
      prevC.file !== nextC.file ||
      prevC.exactQuote !== nextC.exactQuote ||
      prevC.body !== nextC.body ||
      prevC.createdAt !== nextC.createdAt ||
      JSON.stringify(prevC.author) !== JSON.stringify(nextC.author);
    if (coreChanged) {
      const spoof = checkAuthorEmailSpoof(nextC.author, actor);
      if (spoof) return { ok: false, reason: spoof };
      if (level !== "moderate" && !isCommentAuthorOwnedByActor(prevC.author, actor)) {
        return {
          ok: false,
          reason: `Cannot modify another collaborator's comment`,
        };
      }
    }

    if (Boolean(prevC.resolved) !== Boolean(nextC.resolved)) {
      if (level === "own" && !isCommentAuthorOwnedByActor(prevC.author, actor)) {
        return {
          ok: false,
          reason: `Comment privilege 'own' only allows resolving or reopening your own comments`,
        };
      }
    }

    const prevReplies = prevC.replies ?? [];
    const nextReplies = nextC.replies ?? [];
    if (JSON.stringify(prevReplies) !== JSON.stringify(nextReplies)) {
      const prevRepById = new Map(prevReplies.map((r) => [r.id, r]));
      const nextRepById = new Map(nextReplies.map((r) => [r.id, r]));

      for (const nr of nextReplies) {
        if (!prevRepById.has(nr.id)) {
          const spoof = checkAuthorEmailSpoof(nr.author, actor);
          if (spoof) return { ok: false, reason: spoof };
        }
      }
      for (const pr of prevReplies) {
        const nr = nextRepById.get(pr.id);
        if (!nr) {
          if (level !== "moderate" && !isCommentAuthorOwnedByActor(pr.author, actor)) {
            return { ok: false, reason: "Cannot delete another collaborator's reply" };
          }
        } else if (JSON.stringify(pr) !== JSON.stringify(nr)) {
          const spoof = checkAuthorEmailSpoof(nr.author, actor);
          if (spoof) return { ok: false, reason: spoof };
          if (level !== "moderate" && !isCommentAuthorOwnedByActor(pr.author, actor)) {
            return { ok: false, reason: "Cannot edit another collaborator's reply" };
          }
        }
      }
    }
  }

  return { ok: true };
}

function autoSummaryMessage(
  prevFiles: Record<string, string>,
  nextFiles: Record<string, string>,
  stats: RevisionDiffStats,
): string {
  const changedNames: string[] = [];
  for (const file of Object.keys(nextFiles).sort()) {
    if (normalizeLineEndings(prevFiles[file] ?? "") !== normalizeLineEndings(nextFiles[file] ?? "")) {
      changedNames.push(file);
    }
  }
  const filesLabel =
    changedNames.length === 0
      ? "checkpoint"
      : changedNames.length <= 2
        ? changedNames.join(", ")
        : `${changedNames[0]} (+${changedNames.length - 1} more)`;
  return `Edited ${filesLabel} (+${stats.linesAdded}/-${stats.linesRemoved})`;
}

/**
 * Authoritative per-document Relay Session Store backed by SQLite
 * (`ctx.storage.sql` on Cloudflare Durable Objects, or `bun:sqlite` in Bun).
 *
 * Manages:
 * - Content-addressed `.qmd` blobs (`blobs`)
 * - Immutable Pass-1 HTML/manifest versions (`pass1_versions`)
 * - Immutable tree/DAG revisions (`revisions`)
 * - Live CRDT branches (`branches`) with prose-only enforcement, auto/named checkpoints,
 *   non-destructive rollbacks, and branching from any historical revision.
 */
export class RelaySessionStore {
  private readonly sql: RelaySqlStorage;
  private readonly callbacks: BroadcastCallbacks;
  private readonly runtimes = new Map<string, BranchRuntime>();

  constructor(sql: RelaySqlStorage, callbacks: BroadcastCallbacks) {
    this.sql = sql;
    this.callbacks = callbacks;
    this.initSchema();
  }

  private initSchema(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS session_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS blobs (
        sha256 TEXT PRIMARY KEY,
        content TEXT NOT NULL
      );
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pass1_versions (
        id TEXT PRIMARY KEY,
        html_key TEXT NOT NULL,
        assets_json TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        base_hashes_json TEXT NOT NULL,
        pages_json TEXT,
        default_route TEXT,
        created_at TEXT NOT NULL
      );
    `);
    try {
      this.sql.exec("ALTER TABLE pass1_versions ADD COLUMN pages_json TEXT");
    } catch {
      // Column already exists
    }
    try {
      this.sql.exec("ALTER TABLE pass1_versions ADD COLUMN default_route TEXT");
    } catch {
      // Column already exists
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS revisions (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        branch_id TEXT NOT NULL,
        pass1_version_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        authors_json TEXT NOT NULL,
        message TEXT NOT NULL,
        files_json TEXT NOT NULL,
        stats_json TEXT NOT NULL,
        restored_from TEXT,
        created_at TEXT NOT NULL
      );
    `);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS branches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_revision_id TEXT NOT NULL,
        head_revision_id TEXT NOT NULL,
        pass1_version_id TEXT NOT NULL,
        ydoc_state BLOB NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL
      );
    `);
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO session_meta (key, value) VALUES (?, ?)",
      key,
      value,
    );
  }

  private getMeta(key: string): string | null {
    const rows = this.sql.exec<{ value: string }>(
      "SELECT value FROM session_meta WHERE key = ?",
      key,
    );
    return rows[0]?.value ?? null;
  }

  public isInitialized(): boolean {
    return this.getMeta("sessionId") !== null;
  }

  public getSessionId(): string {
    return this.getMeta("sessionId") ?? "";
  }

  public getRootFile(): string {
    return this.getMeta("rootFile") ?? "";
  }

  public getTitle(): string {
    return this.getMeta("title") ?? this.getRootFile();
  }

  public getKnitrInlineR(): boolean {
    return this.getMeta("knitrInlineR") === "1";
  }

  public getAccessPolicy(): SessionAccessPolicy | null {
    const raw = this.getMeta("accessPolicy");
    if (!raw) return null;
    try {
      return JSON.parse(raw) as SessionAccessPolicy;
    } catch {
      return null;
    }
  }

  public updateAccessPolicy(patch: Partial<SessionAccessPolicy>): SessionAccessPolicy {
    const cur = this.getAccessPolicy() ?? { editors: [], commenters: [], viewers: [] };
    const next: SessionAccessPolicy = { ...cur };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      (next as unknown as Record<string, unknown>)[k] = v;
    }
    if (next.collaboratorPermissions) {
      const normalized: NonNullable<SessionAccessPolicy["collaboratorPermissions"]> = {};
      for (const [rawEmail, override] of Object.entries(next.collaboratorPermissions)) {
        const normEmail = rawEmail.trim().toLowerCase();
        if (!normEmail || !override || typeof override !== "object") continue;
        const cleanOverride: typeof override = {};
        if (typeof override.canViewHistory === "boolean") {
          cleanOverride.canViewHistory = override.canViewHistory;
        }
        if (override.branches !== undefined) {
          cleanOverride.branches = override.branches;
        }
        if (override.commentLevel !== undefined) {
          cleanOverride.commentLevel = override.commentLevel;
        }
        if (Object.keys(cleanOverride).length > 0) {
          normalized[normEmail] = cleanOverride;
        }
      }
      if (Object.keys(normalized).length > 0) {
        next.collaboratorPermissions = normalized;
      } else {
        delete next.collaboratorPermissions;
      }
    }
    this.setMeta("accessPolicy", JSON.stringify(next));
    return next;
  }

  public revoke(): void {
    this.updateAccessPolicy({ revoked: true });
  }

  /**
   * Permanently wipe all SQLite tables and in-memory CRDT state for this session
   * (used by `prozen relay reset` to start fresh without deleting the Worker or bucket).
   */
  public purge(): void {
    this.close();
    this.sql.exec("DELETE FROM branches");
    this.sql.exec("DELETE FROM revisions");
    this.sql.exec("DELETE FROM pass1_versions");
    this.sql.exec("DELETE FROM blobs");
    this.sql.exec("DELETE FROM session_meta");
  }

  public getDisplayNames(): Record<string, string> {
    const raw = this.getMeta("displayNames");
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        const normKey = k.trim().toLowerCase();
        if (normKey && typeof v === "string" && v.trim()) {
          out[normKey] = v.trim().slice(0, 48);
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  public getDisplayName(email: string): string | undefined {
    const norm = email.trim().toLowerCase();
    if (!norm) return undefined;
    return this.getDisplayNames()[norm];
  }

  public setDisplayName(email: string, displayName: string | null): Record<string, string> {
    const norm = email.trim().toLowerCase();
    if (!norm) return this.getDisplayNames();
    const map = this.getDisplayNames();
    const cleaned = typeof displayName === "string" ? displayName.trim().slice(0, 48) : "";
    if (!cleaned || cleaned === "You" || cleaned === "Collaborator") {
      delete map[norm];
    } else {
      map[norm] = cleaned;
    }
    this.setMeta("displayNames", JSON.stringify(map));
    return map;
  }

  public getSessionSummary(): RelaySessionIndexEntry {
    const policy = this.getAccessPolicy();
    const branches = this.listBranches();
    const revRow = this.sql.exec<{ latest: string | null }>(
      "SELECT MAX(created_at) AS latest FROM revisions",
    )[0];
    const updatedAt =
      revRow?.latest ||
      this.getMeta("updatedAt") ||
      this.getMeta("createdAt") ||
      new Date().toISOString();
    return {
      sessionId: this.getSessionId(),
      rootFile: this.getRootFile(),
      title: this.getTitle() || undefined,
      revoked: Boolean(policy?.revoked),
      expiresAt: policy?.expiresAt ?? null,
      branchCount: branches.length,
      updatedAt,
    };
  }

  private storeFilesAsBlobs(files: Record<string, string>): Record<string, string> {
    const hashes: Record<string, string> = {};
    for (const [relFile, raw] of Object.entries(files)) {
      const norm = normalizeLineEndings(raw);
      const digest = sha256(norm);
      hashes[relFile] = digest;
      this.sql.exec(
        "INSERT OR IGNORE INTO blobs (sha256, content) VALUES (?, ?)",
        digest,
        norm,
      );
    }
    return hashes;
  }

  private loadFilesFromHashes(hashes: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [relFile, digest] of Object.entries(hashes)) {
      const rows = this.sql.exec<{ content: string }>(
        "SELECT content FROM blobs WHERE sha256 = ?",
        digest,
      );
      out[relFile] = rows[0]?.content ?? "";
    }
    return out;
  }

  private getBasePublishFileHashes(): Record<string, string> {
    const raw = this.getMeta("baseFiles");
    if (!raw) return {};
    try {
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      return {};
    }
  }

  public getBasePublishFiles(): Record<string, string> {
    const hashes = this.getBasePublishFileHashes();
    if (Object.keys(hashes).length === 0) return {};
    return this.loadFilesFromHashes(hashes);
  }

  private getAllBranchBaseHashes(): Record<string, Record<string, string>> {
    const raw = this.getMeta("branchBaseHashes");
    if (!raw) return {};
    try {
      return JSON.parse(raw) as Record<string, Record<string, string>>;
    } catch {
      return {};
    }
  }

  private getBranchBaseHashes(branchId: string, fallback: Record<string, string>): Record<string, string> {
    const all = this.getAllBranchBaseHashes();
    return all[branchId] ? { ...all[branchId] } : { ...fallback };
  }

  private setBranchBaseHashes(branchId: string, hashes: Record<string, string>): void {
    const all = this.getAllBranchBaseHashes();
    all[branchId] = { ...hashes };
    this.setMeta("branchBaseHashes", JSON.stringify(all));
  }

  private createSeededYDoc(
    files: Record<string, string>,
    commentsToCopy?: ProzenCommentAnchor[],
  ): Y.Doc {
    const doc = new Y.Doc();
    doc.transact(() => {
      getFilesMap(doc);
      getCommentsArray(doc);
      getMetaMap(doc).set("schemaVersion", CRDT_SCHEMA_VERSION);
      for (const [relFile, content] of Object.entries(files)) {
        getOrCreateFileText(doc, relFile, content, ORIGIN_SYSTEM);
      }
      if (commentsToCopy && commentsToCopy.length > 0) {
        const arr = getCommentsArray(doc);
        for (const c of commentsToCopy) {
          const m = new Y.Map<unknown>();
          m.set("id", c.id);
          m.set("file", c.file);
          m.set("startRel", c.startRel);
          m.set("endRel", c.endRel);
          m.set("exactQuote", c.exactQuote);
          m.set("author", c.author);
          m.set("createdAt", c.createdAt);
          m.set("body", c.body);
          m.set("resolved", Boolean(c.resolved));
          const rArr = new Y.Array();
          if (c.replies && c.replies.length > 0) {
            rArr.push(c.replies);
          }
          m.set("replies", rArr);
          arr.push([m]);
        }
      }
    }, ORIGIN_SYSTEM);
    return doc;
  }

  /**
   * Publish initial Pass-1 bundle and seed the `main` branch + initial `publish` revision.
   */
  public publishInitial(input: PublishInitialInput): {
    sessionId: string;
    pass1VersionId: string;
    revision: RelayRevisionSummary;
    branch: RelayBranchInfo;
  } {
    const now = new Date().toISOString();
    const normalizedFiles: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.files)) {
      normalizedFiles[k] = normalizeLineEndings(v);
    }

    const fileHashes = this.storeFilesAsBlobs(normalizedFiles);
    const pass1VersionId = makeShortId("p1");
    const revId = makeShortId("rev");
    const branchId = "main";
    const author = input.author ?? input.accessPolicy.hostEmail ?? "host";

    this.setMeta("sessionId", input.sessionId);
    this.setMeta("rootFile", input.rootFile);
    this.setMeta("title", input.title ?? input.rootFile);
    this.setMeta("watchedFiles", JSON.stringify(Object.keys(normalizedFiles).sort()));
    this.setMeta("knitrInlineR", input.manifest.knitrInlineR ? "1" : "0");
    this.setMeta("accessPolicy", JSON.stringify(input.accessPolicy));
    this.setMeta("baseFiles", JSON.stringify(fileHashes));
    this.setBranchBaseHashes(branchId, fileHashes);

    this.sql.exec(
      `INSERT INTO pass1_versions (id, html_key, assets_json, manifest_json, base_hashes_json, pages_json, default_route, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      pass1VersionId,
      input.htmlKey,
      JSON.stringify(input.assets),
      JSON.stringify(input.manifest),
      JSON.stringify(fileHashes),
      input.pages ? JSON.stringify(input.pages) : null,
      input.defaultRoute ?? null,
      now,
    );

    const stats: RevisionDiffStats = {
      filesChanged: Object.keys(normalizedFiles).length,
      linesAdded: Object.values(normalizedFiles).reduce((acc, s) => acc + s.split("\n").length, 0),
      linesRemoved: 0,
    };
    const message = input.message ?? `Published ${input.rootFile}`;

    this.sql.exec(
      `INSERT INTO revisions (id, parent_id, branch_id, pass1_version_id, kind, authors_json, message, files_json, stats_json, restored_from, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      revId,
      null,
      branchId,
      pass1VersionId,
      "publish",
      JSON.stringify([author]),
      message,
      JSON.stringify(fileHashes),
      JSON.stringify(stats),
      null,
      now,
    );

    const doc = this.createSeededYDoc(normalizedFiles);
    const ydocState = Y.encodeStateAsUpdate(doc);
    doc.destroy();

    this.sql.exec(
      `INSERT INTO branches (id, name, base_revision_id, head_revision_id, pass1_version_id, ydoc_state, created_by, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      branchId,
      "main",
      revId,
      revId,
      pass1VersionId,
      ydocState,
      author,
      now,
      "active",
    );

    return {
      sessionId: input.sessionId,
      pass1VersionId,
      revision: {
        id: revId,
        parentId: null,
        branchId,
        pass1VersionId,
        kind: "publish",
        authors: [author],
        message,
        stats,
        restoredFrom: null,
        createdAt: now,
      },
      branch: {
        id: branchId,
        name: "main",
        baseRevisionId: revId,
        headRevisionId: revId,
        pass1VersionId,
        createdBy: author,
        createdAt: now,
        status: "active",
      },
    };
  }

  /**
   * Push a refreshed Pass-1 render from the host machine while preserving all collaborator
   * prose edits and comments across branches!
   *
   * - If the host only updated external computation scripts (e.g. Julia/R plots), live branch
   *   prose is untouched and browsers automatically re-apply stale prose onto the fresh Pass-1 HTML.
   * - If the host also modified `.qmd` content (e.g. new code cell), a 3-way merge combines host
   *   changes with live collaborator prose before applying minimal Yjs diffs.
   */
  public publishUpdate(input: PublishUpdateInput): PublishUpdateResult {
    if (!this.isInitialized()) {
      throw new Error("Session has not been initialized");
    }

    const now = new Date().toISOString();
    const prevGlobalBaseHashes = this.getBasePublishFileHashes();
    const nextBaseFiles: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.files)) {
      nextBaseFiles[k] = normalizeLineEndings(v);
    }

    const nextBaseHashes = this.storeFilesAsBlobs(nextBaseFiles);
    const pass1VersionId = makeShortId("p1");
    const author = input.author ?? this.getAccessPolicy()?.hostEmail ?? "host";
    const targetBranchId = input.branchId ?? "main";
    const updateAll = input.updateAllBranches !== false;
    const overwriteProse = Boolean(input.overwriteProse);
    const overwriteAllBranches = overwriteProse && Boolean(input.overwriteAllBranches);

    if (input.title) {
      this.setMeta("title", input.title);
    }
    this.setMeta("watchedFiles", JSON.stringify(Object.keys(nextBaseFiles).sort()));
    this.setMeta("knitrInlineR", input.manifest.knitrInlineR ? "1" : "0");
    this.setMeta("baseFiles", JSON.stringify(nextBaseHashes));

    this.sql.exec(
      `INSERT INTO pass1_versions (id, html_key, assets_json, manifest_json, base_hashes_json, pages_json, default_route, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      pass1VersionId,
      input.htmlKey,
      JSON.stringify(input.assets),
      JSON.stringify(input.manifest),
      JSON.stringify(nextBaseHashes),
      input.pages ? JSON.stringify(input.pages) : null,
      input.defaultRoute ?? null,
      now,
    );

    const branches = this.listBranches().filter(
      (b) => b.status === "active" && (updateAll || b.id === targetBranchId),
    );
    const updatedBranches: string[] = [];
    const overwrittenBranches: string[] = [];
    const removedFiles: Array<{ branchId: string; files: string[] }> = [];
    const conflicts: PublishUpdateConflict[] = [];
    const staleFilesByBranch: Record<string, string[]> = {};
    let primaryRevision: RelayRevisionSummary | null = null;

    for (const b of branches) {
      const shouldOverwrite = overwriteProse && (overwriteAllBranches || b.id === targetBranchId);
      const rt = this.getOrLoadBranchRuntime(b.id);
      const currentBranchFiles = extractFilesFromYDoc(rt.doc);

      const toRemove = Object.keys(currentBranchFiles)
        .filter((relFile) => !(relFile in nextBaseFiles))
        .sort();

      // Before overwriting prose or removing files, snapshot any uncheckpointed edits
      // so collaborator work is always preserved non-destructively in revision history.
      if (shouldOverwrite || toRemove.length > 0) {
        this.createCheckpoint(b.id, { kind: "auto" });
      }
      const latestBranch = this.getBranch(b.id) ?? b;

      const branchBaseHashes = this.getBranchBaseHashes(b.id, prevGlobalBaseHashes);
      const effectivePrevHashes: Record<string, string> = {
        ...prevGlobalBaseHashes,
        ...branchBaseHashes,
      };
      const branchPrevBaseFiles = this.loadFilesFromHashes(effectivePrevHashes);
      const nextBranchBaseHashes: Record<string, string> = {};

      // 1. Prune `.qmd` files removed from the document so orphaned keys never break
      //    subsequent `prozen pull` checks or prose-only edit validation.
      if (toRemove.length > 0) {
        const filesMap = getFilesMap(rt.doc);
        rt.doc.transact(() => {
          for (const relFile of toRemove) {
            filesMap.delete(relFile);
          }
        }, ORIGIN_SYSTEM);
        removedFiles.push({ branchId: b.id, files: toRemove });
      }

      // 2. Sync or 3-way merge host-side `.qmd` changes while preserving collaborator prose edits
      for (const [relFile, nextHostText] of Object.entries(nextBaseFiles)) {
        const nextHash = nextBaseHashes[relFile]!;
        const prevHostHash = branchBaseHashes[relFile] ?? prevGlobalBaseHashes[relFile];
        const prevHostText = prevHostHash ? branchPrevBaseFiles[relFile] : undefined;
        const branchText = currentBranchFiles[relFile];

        if (shouldOverwrite) {
          if (branchText === undefined) {
            getOrCreateFileText(rt.doc, relFile, nextHostText, ORIGIN_SYSTEM);
          } else if (branchText !== nextHostText) {
            applyTextDiffToYText(getOrCreateFileText(rt.doc, relFile), nextHostText, ORIGIN_SYSTEM);
          }
          nextBranchBaseHashes[relFile] = nextHash;
          continue;
        }

        if (branchText === undefined) {
          getOrCreateFileText(rt.doc, relFile, nextHostText, ORIGIN_SYSTEM);
          nextBranchBaseHashes[relFile] = nextHash;
          continue;
        }

        if (prevHostText === undefined || prevHostText === nextHostText) {
          // Host didn't change this .qmd file relative to this branch's base -> keep branch prose untouched!
          nextBranchBaseHashes[relFile] = prevHostHash ?? nextHash;
          continue;
        }

        if (branchText === prevHostText) {
          // Collaborators hadn't edited this file -> adopt new host content directly
          applyTextDiffToYText(getOrCreateFileText(rt.doc, relFile), nextHostText, ORIGIN_SYSTEM);
          nextBranchBaseHashes[relFile] = nextHash;
        } else {
          // Both host and branch changed this file -> clean 3-way merge preserving collaborator prose!
          const merged = threeWayMergeText(prevHostText, nextHostText, branchText, {
            local: "host-render",
            remote: b.name,
          });
          if (!merged.hasConflicts) {
            applyTextDiffToYText(getOrCreateFileText(rt.doc, relFile), merged.merged, ORIGIN_SYSTEM);
            nextBranchBaseHashes[relFile] = nextHash;
          } else {
            // On conflict, leave branch prose intact so no collaborator text is ever silently overwritten,
            // keep this branch's merge base at `prevHostHash` so subsequent updates do not lose track
            // of the unmerged host change, and report the conflict back to the CLI.
            conflicts.push({
              branchId: b.id,
              file: relFile,
              conflictCount: merged.conflictCount,
            });
            nextBranchBaseHashes[relFile] = prevHostHash!;
          }
        }
      }

      this.setBranchBaseHashes(b.id, nextBranchBaseHashes);
      if (shouldOverwrite) {
        overwrittenBranches.push(b.id);
      }

      const afterFiles = extractFilesFromYDoc(rt.doc);
      const afterHashes = this.storeFilesAsBlobs(afterFiles);
      const prevHeadFiles = this.getRevisionFiles(latestBranch.headRevisionId);
      const stats = computeSnapshotStats(prevHeadFiles, afterFiles);
      const revId = makeShortId("rev");
      const message = input.message ?? `Updated Pass-1 render (${pass1VersionId})`;
      const authors = Array.from(new Set([author, ...rt.pendingAuthors]));
      rt.pendingAuthors.clear();
      rt.dirty = false;

      this.sql.exec(
        `INSERT INTO revisions (id, parent_id, branch_id, pass1_version_id, kind, authors_json, message, files_json, stats_json, restored_from, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        revId,
        latestBranch.headRevisionId,
        b.id,
        pass1VersionId,
        "publish",
        JSON.stringify(authors),
        message,
        JSON.stringify(afterHashes),
        JSON.stringify(stats),
        null,
        now,
      );

      this.sql.exec(
        `UPDATE branches SET head_revision_id = ?, pass1_version_id = ?, ydoc_state = ? WHERE id = ?`,
        revId,
        pass1VersionId,
        Y.encodeStateAsUpdate(rt.doc),
        b.id,
      );

      const stale = Object.entries(afterHashes)
        .filter(([file, hash]) => nextBaseHashes[file] !== hash)
        .map(([file]) => file)
        .sort();
      if (stale.length > 0) {
        staleFilesByBranch[b.id] = stale;
      }

      updatedBranches.push(b.id);
      if (b.id === targetBranchId || primaryRevision === null) {
        primaryRevision = {
          id: revId,
          parentId: latestBranch.headRevisionId,
          branchId: b.id,
          pass1VersionId,
          kind: "publish",
          authors,
          message,
          stats,
          restoredFrom: null,
          createdAt: now,
        };
      }
    }

    if (!primaryRevision) {
      throw new Error(`Target branch not found: ${targetBranchId}`);
    }

    return {
      pass1VersionId,
      revision: primaryRevision,
      updatedBranches,
      overwrittenBranches,
      removedFiles,
      conflicts,
      staleFilesByBranch,
    };
  }

  public getPass1Version(versionId: string): Pass1VersionRecord | null {
    const rows = this.sql.exec<{
      id: string;
      html_key: string;
      assets_json: string;
      manifest_json: string;
      base_hashes_json: string;
      pages_json?: string | null;
      default_route?: string | null;
      created_at: string;
    }>("SELECT * FROM pass1_versions WHERE id = ?", versionId);
    const row = rows[0];
    if (!row) return null;
    const pages = row.pages_json
      ? (JSON.parse(row.pages_json) as Record<string, RelayPageRecord>)
      : undefined;
    return {
      id: row.id,
      htmlKey: row.html_key,
      assets: JSON.parse(row.assets_json) as Record<string, AssetReference>,
      manifest: JSON.parse(row.manifest_json) as PreviewManifest,
      pages,
      defaultRoute: row.default_route ?? undefined,
      baseHashes: JSON.parse(row.base_hashes_json) as Record<string, string>,
      createdAt: row.created_at,
    };
  }

  public getBranch(branchId: string): RelayBranchInfo | null {
    const rows = this.sql.exec<{
      id: string;
      name: string;
      base_revision_id: string;
      head_revision_id: string;
      pass1_version_id: string;
      created_by: string;
      created_at: string;
      status: "active" | "archived";
    }>(
      "SELECT id, name, base_revision_id, head_revision_id, pass1_version_id, created_by, created_at, status FROM branches WHERE id = ?",
      branchId,
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      baseRevisionId: r.base_revision_id,
      headRevisionId: r.head_revision_id,
      pass1VersionId: r.pass1_version_id,
      createdBy: r.created_by,
      createdAt: r.created_at,
      status: r.status,
    };
  }

  public listBranches(): RelayBranchInfo[] {
    const rows = this.sql.exec<{
      id: string;
      name: string;
      base_revision_id: string;
      head_revision_id: string;
      pass1_version_id: string;
      created_by: string;
      created_at: string;
      status: "active" | "archived";
    }>(
      "SELECT id, name, base_revision_id, head_revision_id, pass1_version_id, created_by, created_at, status FROM branches ORDER BY created_at ASC",
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      baseRevisionId: r.base_revision_id,
      headRevisionId: r.head_revision_id,
      pass1VersionId: r.pass1_version_id,
      createdBy: r.created_by,
      createdAt: r.created_at,
      status: r.status,
    }));
  }

  public listRevisions(): RelayRevisionSummary[] {
    const rows = this.sql.exec<{
      id: string;
      parent_id: string | null;
      branch_id: string;
      pass1_version_id: string;
      kind: RevisionKind;
      authors_json: string;
      message: string;
      stats_json: string;
      restored_from: string | null;
      created_at: string;
    }>(
      "SELECT id, parent_id, branch_id, pass1_version_id, kind, authors_json, message, stats_json, restored_from, created_at FROM revisions ORDER BY created_at ASC",
    );
    return rows.map((r) => ({
      id: r.id,
      parentId: r.parent_id,
      branchId: r.branch_id,
      pass1VersionId: r.pass1_version_id,
      kind: r.kind,
      authors: JSON.parse(r.authors_json) as string[],
      message: r.message,
      stats: JSON.parse(r.stats_json) as RevisionDiffStats,
      restoredFrom: r.restored_from,
      createdAt: r.created_at,
    }));
  }

  public getWorkingCopySummary(branchId: string): WorkingCopyDiffSummary | null {
    const branch = this.getBranch(branchId);
    if (!branch) return null;
    const rt = this.getOrLoadBranchRuntime(branchId);
    const liveFiles = extractFilesFromYDoc(rt.doc);
    const headFiles = this.getRevisionFiles(branch.headRevisionId);
    const allFiles = Array.from(new Set([...Object.keys(headFiles), ...Object.keys(liveFiles)])).sort();

    let filesChanged = 0;
    let linesAdded = 0;
    let linesRemoved = 0;
    const changedFiles: string[] = [];

    for (const file of allFiles) {
      const prev = headFiles[file] ?? "";
      const next = liveFiles[file] ?? "";
      if (normalizeLineEndings(prev) === normalizeLineEndings(next)) continue;
      const st = computeFileDiffStats(prev, next);
      if (st.changed) {
        filesChanged++;
        linesAdded += st.added;
        linesRemoved += st.removed;
        changedFiles.push(file);
      }
    }

    if (filesChanged === 0) return null;

    return {
      branchId: branch.id,
      parentId: branch.headRevisionId,
      stats: { filesChanged, linesAdded, linesRemoved },
      changedFiles,
      authors: Array.from(rt.pendingAuthors),
    };
  }

  public getWorkingCopyDetail(branchId: string): RelayRevisionDetail | null {
    const branch = this.getBranch(branchId);
    if (!branch) return null;
    const rt = this.getOrLoadBranchRuntime(branchId);
    const liveFiles = extractFilesFromYDoc(rt.doc);
    const headFiles = this.getRevisionFiles(branch.headRevisionId);

    const diffs: RelayRevisionDetail["diffs"] = [];
    const allFiles = Array.from(new Set([...Object.keys(headFiles), ...Object.keys(liveFiles)])).sort();
    let filesChanged = 0;
    let linesAdded = 0;
    let linesRemoved = 0;

    for (const file of allFiles) {
      const oldText = headFiles[file] ?? "";
      const newText = liveFiles[file] ?? "";
      const st = computeFileDiffStats(oldText, newText);
      if (!st.changed) continue;
      filesChanged++;
      linesAdded += st.added;
      linesRemoved += st.removed;
      diffs.push({
        file,
        added: st.added,
        removed: st.removed,
        unifiedDiff: computeUnifiedDiff(oldText, newText, file),
      });
    }

    return {
      revision: {
        id: "@working",
        parentId: branch.headRevisionId,
        branchId: branch.id,
        pass1VersionId: branch.pass1VersionId,
        kind: "working",
        authors: Array.from(rt.pendingAuthors),
        message: "Working copy (uncommitted)",
        stats: { filesChanged, linesAdded, linesRemoved },
        restoredFrom: null,
        createdAt: new Date().toISOString(),
      },
      files: liveFiles,
      diffs,
    };
  }

  public getHistoryTree(): RelayHistoryPayload {
    const displayNames = this.getDisplayNames();
    const branches = this.listBranches();
    const workingCopy: Record<string, WorkingCopyDiffSummary> = {};
    for (const b of branches) {
      if (b.status !== "active") continue;
      const wc = this.getWorkingCopySummary(b.id);
      if (wc) {
        workingCopy[b.id] = wc;
      }
    }
    return {
      sessionId: this.getSessionId(),
      rootFile: this.getRootFile(),
      branches,
      revisions: this.listRevisions(),
      ...(Object.keys(displayNames).length > 0 ? { displayNames } : {}),
      ...(Object.keys(workingCopy).length > 0 ? { workingCopy } : {}),
    };
  }

  /**
   * Compute the set of revision IDs visible to an actor with `capabilities`.
   * Returns `null` when all branches are allowed (unrestricted).
   * For restricted branch scopes (e.g. `"main"` or `["main", "draft-2"]`), walks
   * each allowed branch's ancestor lineage so hidden branches never leak.
   */
  public getAllowedRevisionIds(capabilities: SessionCapabilities): Set<string> | null {
    if (!capabilities.allowedBranches || capabilities.allowedBranches === "all") {
      return null;
    }
    const allowedBranches = this.listBranches().filter((b) =>
      isBranchAllowedForCapabilities(b.id, capabilities),
    );
    const allRevs = this.listRevisions();
    const revById = new Map(allRevs.map((r) => [r.id, r]));
    const allowed = new Set<string>();
    for (const branch of allowedBranches) {
      let curId: string | null = branch.headRevisionId;
      while (curId && !allowed.has(curId)) {
        const rev = revById.get(curId);
        if (!rev) break;
        allowed.add(rev.id);
        curId = rev.parentId;
      }
    }
    return allowed;
  }

  public isRevisionAllowedForCapabilities(
    revId: string,
    capabilities: SessionCapabilities,
  ): boolean {
    const allowed = this.getAllowedRevisionIds(capabilities);
    return allowed === null || allowed.has(revId);
  }

  public getHistoryTreeForCapabilities(capabilities: SessionCapabilities): RelayHistoryPayload {
    const full = this.getHistoryTree();
    if (!capabilities.allowedBranches || capabilities.allowedBranches === "all") {
      return full;
    }
    const allowedBranches = full.branches.filter((b) =>
      isBranchAllowedForCapabilities(b.id, capabilities),
    );
    const revById = new Map(full.revisions.map((r) => [r.id, r]));
    const allowedRevIds = new Set<string>();
    for (const branch of allowedBranches) {
      let curId: string | null = branch.headRevisionId;
      while (curId && !allowedRevIds.has(curId)) {
        const rev = revById.get(curId);
        if (!rev) break;
        allowedRevIds.add(rev.id);
        curId = rev.parentId;
      }
    }
    const filteredWorkingCopy: Record<string, WorkingCopyDiffSummary> = {};
    if (full.workingCopy) {
      const allowedBranchIds = new Set(allowedBranches.map((b) => b.id));
      for (const [bId, wc] of Object.entries(full.workingCopy)) {
        if (allowedBranchIds.has(bId)) {
          filteredWorkingCopy[bId] = wc;
        }
      }
    }
    const { workingCopy: _ignoredWc, ...fullRest } = full;
    return {
      ...fullRest,
      branches: allowedBranches,
      revisions: full.revisions.filter((r) => allowedRevIds.has(r.id)),
      ...(Object.keys(filteredWorkingCopy).length > 0 ? { workingCopy: filteredWorkingCopy } : {}),
    };
  }

  public getRevisionSummary(revId: string): RelayRevisionSummary | null {
    const rows = this.sql.exec<{
      id: string;
      parent_id: string | null;
      branch_id: string;
      pass1_version_id: string;
      kind: RevisionKind;
      authors_json: string;
      message: string;
      stats_json: string;
      restored_from: string | null;
      created_at: string;
    }>(
      "SELECT id, parent_id, branch_id, pass1_version_id, kind, authors_json, message, stats_json, restored_from, created_at FROM revisions WHERE id = ?",
      revId,
    );
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      parentId: r.parent_id,
      branchId: r.branch_id,
      pass1VersionId: r.pass1_version_id,
      kind: r.kind,
      authors: JSON.parse(r.authors_json) as string[],
      message: r.message,
      stats: JSON.parse(r.stats_json) as RevisionDiffStats,
      restoredFrom: r.restored_from,
      createdAt: r.created_at,
    };
  }

  public getRevisionFileHashes(revId: string): Record<string, string> {
    const rows = this.sql.exec<{ files_json: string }>(
      "SELECT files_json FROM revisions WHERE id = ?",
      revId,
    );
    const row = rows[0];
    if (!row) return {};
    return JSON.parse(row.files_json) as Record<string, string>;
  }

  public getRevisionFiles(revId: string): Record<string, string> {
    const hashes = this.getRevisionFileHashes(revId);
    if (Object.keys(hashes).length === 0) return {};
    return this.loadFilesFromHashes(hashes);
  }

  public getRevisionDetail(revId: string, compareWithRevId?: string): RelayRevisionDetail | null {
    const rev = this.getRevisionSummary(revId);
    if (!rev) return null;
    const files = this.getRevisionFiles(revId);
    const compareId = compareWithRevId ?? rev.parentId;
    const baseFiles = compareId ? this.getRevisionFiles(compareId) : {};

    const diffs: RelayRevisionDetail["diffs"] = [];
    const allFiles = Array.from(new Set([...Object.keys(baseFiles), ...Object.keys(files)])).sort();
    for (const file of allFiles) {
      const oldText = baseFiles[file] ?? "";
      const newText = files[file] ?? "";
      const st = computeFileDiffStats(oldText, newText);
      if (!st.changed) continue;
      diffs.push({
        file,
        added: st.added,
        removed: st.removed,
        unifiedDiff: computeUnifiedDiff(oldText, newText, file),
      });
    }

    return { revision: rev, files, diffs };
  }

  /**
   * Hydrate (or retrieve cached) live Yjs `Y.Doc` + Awareness for `branchId`.
   */
  public getOrLoadBranchRuntime(branchId: string): BranchRuntime {
    const existing = this.runtimes.get(branchId);
    if (existing) return existing;

    const rows = this.sql.exec<{ ydoc_state: unknown }>(
      "SELECT ydoc_state FROM branches WHERE id = ?",
      branchId,
    );
    const row = rows[0];
    if (!row) {
      throw new Error(`Unknown branch: ${branchId}`);
    }

    const doc = new Y.Doc();
    const stateBytes = toUint8Array(row.ydoc_state);
    if (stateBytes.byteLength > 0) {
      Y.applyUpdate(doc, stateBytes, ORIGIN_SYSTEM);
    }
    const awareness = new awarenessProtocol.Awareness(doc);
    awareness.setLocalState(null);

    const runtime: BranchRuntime = {
      branchId,
      doc,
      awareness,
      clientAwarenessIds: new Map(),
      pendingAuthors: new Set(),
      dirty: false,
    };

    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === ORIGIN_SYSTEM) return;
      const exclude = isClientOrigin(origin) ? origin.sender : undefined;
      this.callbacks.onBroadcastBinary(branchId, encodeSyncUpdateFrame(update), exclude);
    });

    awareness.on(
      "update",
      (
        changes: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown,
      ) => {
        const sender = isClientOrigin(origin) ? origin.sender : undefined;
        if (sender !== undefined) {
          let set = runtime.clientAwarenessIds.get(sender);
          if (!set) {
            set = new Set();
            runtime.clientAwarenessIds.set(sender, set);
          }
          for (const id of changes.added) set.add(id);
          for (const id of changes.updated) set.add(id);
          for (const id of changes.removed) set.delete(id);
        }
        const changed = [...changes.added, ...changes.updated, ...changes.removed];
        if (changed.length > 0) {
          this.callbacks.onBroadcastBinary(
            branchId,
            encodeAwarenessUpdateFrame(awareness, changed),
            sender,
          );
        }
      },
    );

    this.runtimes.set(branchId, runtime);
    return runtime;
  }

  /**
   * Compute which files in `branchId`'s live Y.Doc differ from its current Pass-1 HTML base hashes.
   * Sent as `staleFiles` on connect so browsers automatically live-morph updated prose on top of Pass-1 HTML!
   */
  public getStaleFilesForBranch(branchId: string): string[] {
    const branch = this.getBranch(branchId);
    if (!branch) return [];
    const pass1 = this.getPass1Version(branch.pass1VersionId);
    if (!pass1) return [];
    const rt = this.getOrLoadBranchRuntime(branchId);
    const liveFiles = extractFilesFromYDoc(rt.doc);
    const liveHashes = hashFilesMap(liveFiles);
    const stale: string[] = [];
    for (const [file, hash] of Object.entries(liveHashes)) {
      if (pass1.baseHashes[file] !== hash) {
        stale.push(file);
      }
    }
    return stale.sort();
  }

  public handleClientConnect(
    branchId: string,
    sender: unknown,
    sendBinary: (frame: Uint8Array) => void,
  ): void {
    const rt = this.getOrLoadBranchRuntime(branchId);
    sendBinary(encodeSyncStep1Frame(rt.doc));
    const states = rt.awareness.getStates();
    if (states.size > 0) {
      sendBinary(encodeAwarenessUpdateFrame(rt.awareness, Array.from(states.keys())));
    }
    if (!rt.clientAwarenessIds.has(sender)) {
      rt.clientAwarenessIds.set(sender, new Set());
    }
  }

  public handleClientDisconnect(branchId: string, sender: unknown): void {
    const rt = this.runtimes.get(branchId);
    if (!rt) return;
    const ids = rt.clientAwarenessIds.get(sender);
    rt.clientAwarenessIds.delete(sender);
    if (ids && ids.size > 0) {
      awarenessProtocol.removeAwarenessStates(rt.awareness, Array.from(ids), null);
    }
  }

  private persistBranchYDoc(branchId: string, doc: Y.Doc): void {
    this.sql.exec(
      "UPDATE branches SET ydoc_state = ? WHERE id = ?",
      Y.encodeStateAsUpdate(doc),
      branchId,
    );
  }

  /**
   * Process an incoming binary Yjs sync / awareness frame from an authenticated client,
   * strictly enforcing role capabilities AND prose-only security rules via shadow validation
   * before mutating the live branch `Y.Doc`.
   */
  public applyClientBinary(
    branchId: string,
    sender: unknown,
    actor: AuthenticatedActor,
    data: Uint8Array,
    sendBinary: (frame: Uint8Array) => void,
  ): BinaryApplyResult {
    if (data.byteLength === 0) return { ok: true };
    const rt = this.getOrLoadBranchRuntime(branchId);

    try {
      const decoder = decoding.createDecoder(data);
      const msgType = decoding.readVarUint(decoder);

      if (msgType === CRDT_MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(decoder);
        awarenessProtocol.applyAwarenessUpdate(
          rt.awareness,
          update,
          { kind: "client", sender } satisfies ClientOrigin,
        );
        return { ok: true, mutatedAwareness: true };
      }

      if (msgType !== CRDT_MSG_SYNC) {
        return { ok: false, rejected: { reason: `Unknown binary frame type: ${msgType}` } };
      }

      const syncType = decoding.peekVarUint(decoder);

      // SyncStep1 is read-only handshake — always allowed for authenticated users
      if (syncType === syncProtocol.messageYjsSyncStep1) {
        const replyEncoder = encoding.createEncoder();
        encoding.writeVarUint(replyEncoder, CRDT_MSG_SYNC);
        syncProtocol.readSyncMessage(decoder, replyEncoder, rt.doc, ORIGIN_SYSTEM);
        if (encoding.length(replyEncoder) > 1) {
          sendBinary(encoding.toUint8Array(replyEncoder));
        }
        return { ok: true };
      }

      // Mutations (SyncStep2 / Update): strictly read-only actors cannot mutate the Y.Doc
      if (!actor.capabilities.canEdit && !actor.capabilities.canComment) {
        return {
          ok: false,
          rejected: { reason: `Read-only ${actor.role} role cannot modify this document` },
        };
      }

      // Shadow-apply update to inspect exact resulting files + comments BEFORE touching live Y.Doc!
      const shadow = new Y.Doc();
      Y.applyUpdate(shadow, Y.encodeStateAsUpdate(rt.doc));
      const shadowDecoder = decoding.createDecoder(data);
      decoding.readVarUint(shadowDecoder); // consume CRDT_MSG_SYNC
      const dummyReply = encoding.createEncoder();
      encoding.writeVarUint(dummyReply, CRDT_MSG_SYNC);
      syncProtocol.readSyncMessage(shadowDecoder, dummyReply, shadow, "shadow");

      const prevFiles = extractFilesFromYDoc(rt.doc);
      const nextFiles = extractFilesFromYDoc(shadow);
      const prevCommentsLen = getCommentsArray(rt.doc).length;
      const nextCommentsLen = getCommentsArray(shadow).length;
      const prevComments = listAnchoredComments(rt.doc);
      const nextComments = listAnchoredComments(shadow);
      const commentsBeforeJson = JSON.stringify(prevComments);
      const commentsAfterJson = JSON.stringify(nextComments);
      const mutatedComments =
        prevCommentsLen !== nextCommentsLen || commentsBeforeJson !== commentsAfterJson;

      let mutatedFiles = false;
      const allKeys = new Set([...Object.keys(prevFiles), ...Object.keys(nextFiles)]);
      for (const k of allKeys) {
        if (prevFiles[k] !== nextFiles[k]) {
          mutatedFiles = true;
          break;
        }
      }
      shadow.destroy();

      if (mutatedFiles) {
        if (!actor.capabilities.canEdit) {
          return {
            ok: false,
            rejected: { reason: `Role '${actor.role}' cannot edit document prose` },
          };
        }

        // Enforce strict prose-only security rules against the published base snapshot!
        const baseFiles = this.getBasePublishFiles();
        const check = validateProseOnlyFiles(baseFiles, nextFiles, {
          allowBareR: this.getKnitrInlineR(),
        });
        if (!check.ok) {
          return { ok: false, rejected: { file: check.file, reason: check.reason } };
        }
      }

      if (mutatedComments) {
        const commentCheck = validateCommentMutation(prevComments, nextComments, actor);
        if (!commentCheck.ok) {
          return {
            ok: false,
            rejected: { reason: commentCheck.reason },
          };
        }
      }

      // Validation passed — apply to live branch Y.Doc and persist immediately!
      const replyEncoder = encoding.createEncoder();
      encoding.writeVarUint(replyEncoder, CRDT_MSG_SYNC);
      syncProtocol.readSyncMessage(
        decoder,
        replyEncoder,
        rt.doc,
        { kind: "client", sender } satisfies ClientOrigin,
      );
      if (encoding.length(replyEncoder) > 1) {
        sendBinary(encoding.toUint8Array(replyEncoder));
      }

      if (mutatedFiles || mutatedComments) {
        this.persistBranchYDoc(branchId, rt.doc);
      }

      if (mutatedFiles) {
        const awName = !actor.email
          ? this.getPeerAwarenessState(branchId, sender)?.user?.name?.trim()
          : undefined;
        const effectiveAuthor =
          actor.email ??
          (awName && awName !== "You" && awName !== "Collaborator" ? awName : actor.name);
        rt.pendingAuthors.add(effectiveAuthor);
        rt.dirty = true;
        this.callbacks.onBranchDirty?.(branchId);
      }

      return { ok: true, mutatedFiles, mutatedComments };
    } catch (err) {
      return {
        ok: false,
        rejected: { reason: err instanceof Error ? err.message : "Invalid CRDT payload" },
      };
    }
  }

  /**
   * Create an immutable revision checkpoint on `branchId` (either automatic idle checkpoint
   * or explicit user-named milestone). Returns `null` if no files changed and `!force`.
   */
  public createCheckpoint(
    branchId: string,
    options: { kind: "auto" | "named"; author?: string; message?: string; force?: boolean },
  ): RelayRevisionSummary | null {
    const branch = this.getBranch(branchId);
    if (!branch) throw new Error(`Unknown branch: ${branchId}`);

    const rt = this.getOrLoadBranchRuntime(branchId);
    const currentFiles = extractFilesFromYDoc(rt.doc);
    const headFiles = this.getRevisionFiles(branch.headRevisionId);
    const stats = computeSnapshotStats(headFiles, currentFiles);

    if (!options.force && stats.filesChanged === 0) {
      rt.dirty = false;
      return null;
    }

    const fileHashes = this.storeFilesAsBlobs(currentFiles);
    const revId = makeShortId("rev");
    const now = new Date().toISOString();
    const authors = Array.from(
      new Set([
        ...rt.pendingAuthors,
        ...(options.author ? [options.author] : []),
      ]),
    );
    if (authors.length === 0) authors.push("collaborator");

    const message =
      options.message?.trim() ||
      (options.kind === "named" ? "Saved checkpoint" : autoSummaryMessage(headFiles, currentFiles, stats));

    this.sql.exec(
      `INSERT INTO revisions (id, parent_id, branch_id, pass1_version_id, kind, authors_json, message, files_json, stats_json, restored_from, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      revId,
      branch.headRevisionId,
      branchId,
      branch.pass1VersionId,
      options.kind,
      JSON.stringify(authors),
      message,
      JSON.stringify(fileHashes),
      JSON.stringify(stats),
      null,
      now,
    );

    this.sql.exec(
      "UPDATE branches SET head_revision_id = ?, ydoc_state = ? WHERE id = ?",
      revId,
      Y.encodeStateAsUpdate(rt.doc),
      branchId,
    );

    rt.pendingAuthors.clear();
    rt.dirty = false;

    return {
      id: revId,
      parentId: branch.headRevisionId,
      branchId,
      pass1VersionId: branch.pass1VersionId,
      kind: options.kind,
      authors,
      message,
      stats,
      restoredFrom: null,
      createdAt: now,
    };
  }

  /**
   * Flush auto-checkpoints for every dirty branch (invoked by Durable Object Alarm or before export).
   */
  public flushDirtyCheckpoints(): RelayRevisionSummary[] {
    const created: RelayRevisionSummary[] = [];
    for (const [branchId, rt] of this.runtimes.entries()) {
      if (rt.dirty) {
        const rev = this.createCheckpoint(branchId, { kind: "auto" });
        if (rev) created.push(rev);
      }
    }
    return created;
  }

  /**
   * Non-destructive rollback: first snapshots any unsaved dirty edits on `branchId`,
   * then applies minimal diffs in the live branch `Y.Doc` to match `targetRevId` and
   * records a new `rollback` revision pointing at `restoredFrom = targetRevId`.
   */
  public rollbackBranch(
    branchId: string,
    targetRevId: string,
    author: string,
    message?: string,
  ): RelayRevisionSummary {
    const branch = this.getBranch(branchId);
    if (!branch) throw new Error(`Unknown branch: ${branchId}`);
    const targetRev = this.getRevisionSummary(targetRevId);
    if (!targetRev) throw new Error(`Unknown revision: ${targetRevId}`);

    // Preserve any uncheckpointed edits before rolling back so nothing is ever lost!
    this.createCheckpoint(branchId, { kind: "auto", author });
    const latestBranch = this.getBranch(branchId)!;

    const targetFiles = this.getRevisionFiles(targetRevId);
    const rt = this.getOrLoadBranchRuntime(branchId);
    const beforeFiles = extractFilesFromYDoc(rt.doc);

    // Apply minimal diffs to live Y.Doc (broadcasts automatically to connected browsers!)
    for (const [relFile, content] of Object.entries(targetFiles)) {
      const yText = getOrCreateFileText(rt.doc, relFile);
      applyTextDiffToYText(yText, content, { kind: "client", sender: null } satisfies ClientOrigin);
    }

    const afterFiles = extractFilesFromYDoc(rt.doc);
    const fileHashes = this.storeFilesAsBlobs(afterFiles);
    const stats = computeSnapshotStats(beforeFiles, afterFiles);
    const revId = makeShortId("rev");
    const now = new Date().toISOString();
    const finalMsg = message?.trim() || `Restored ${targetRevId} (${targetRev.message})`;

    this.sql.exec(
      `INSERT INTO revisions (id, parent_id, branch_id, pass1_version_id, kind, authors_json, message, files_json, stats_json, restored_from, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      revId,
      latestBranch.headRevisionId,
      branchId,
      latestBranch.pass1VersionId,
      "rollback",
      JSON.stringify([author]),
      finalMsg,
      JSON.stringify(fileHashes),
      JSON.stringify(stats),
      targetRevId,
      now,
    );

    this.sql.exec(
      "UPDATE branches SET head_revision_id = ?, ydoc_state = ? WHERE id = ?",
      revId,
      Y.encodeStateAsUpdate(rt.doc),
      branchId,
    );

    rt.pendingAuthors.clear();
    rt.dirty = false;

    return {
      id: revId,
      parentId: latestBranch.headRevisionId,
      branchId,
      pass1VersionId: latestBranch.pass1VersionId,
      kind: "rollback",
      authors: [author],
      message: finalMsg,
      stats,
      restoredFrom: targetRevId,
      createdAt: now,
    };
  }

  /**
   * Fork a new independent branch from ANY historical revision `fromRevId` in the tree.
   */
  public createBranch(
    rawName: string,
    fromRevId: string,
    author: string,
    options?: { copyComments?: boolean },
  ): { branch: RelayBranchInfo; revision: RelayRevisionSummary } {
    const sourceRev = this.getRevisionSummary(fromRevId);
    if (!sourceRev) {
      throw new Error(`Unknown base revision: ${fromRevId}`);
    }

    const displayName = rawName.trim() || "draft";
    const baseSlug = slugifyBranchName(displayName);
    let branchId = baseSlug;
    if (this.getBranch(branchId)) {
      branchId = `${baseSlug}-${shortHash(`${Date.now()}-${Math.random()}`, 4)}`;
    }

    const sourceFiles = this.getRevisionFiles(fromRevId);
    const fileHashes = this.storeFilesAsBlobs(sourceFiles);

    // Optionally copy anchored comments when forking from a branch's current head
    let commentsToCopy: ProzenCommentAnchor[] | undefined;
    if (options?.copyComments) {
      const sourceBranch = this.getBranch(sourceRev.branchId);
      if (sourceBranch && sourceBranch.headRevisionId === fromRevId) {
        const sourceRt = this.getOrLoadBranchRuntime(sourceBranch.id);
        commentsToCopy = listAnchoredComments(sourceRt.doc);
      }
    }

    const doc = this.createSeededYDoc(sourceFiles, commentsToCopy);
    const ydocState = Y.encodeStateAsUpdate(doc);
    doc.destroy();

    const now = new Date().toISOString();
    const revId = makeShortId("rev");
    const message = `Branched '${displayName}' from ${fromRevId}`;
    const stats: RevisionDiffStats = { filesChanged: 0, linesAdded: 0, linesRemoved: 0 };

    this.sql.exec(
      `INSERT INTO revisions (id, parent_id, branch_id, pass1_version_id, kind, authors_json, message, files_json, stats_json, restored_from, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      revId,
      fromRevId,
      branchId,
      sourceRev.pass1VersionId,
      "branch",
      JSON.stringify([author]),
      message,
      JSON.stringify(fileHashes),
      JSON.stringify(stats),
      null,
      now,
    );

    this.sql.exec(
      `INSERT INTO branches (id, name, base_revision_id, head_revision_id, pass1_version_id, ydoc_state, created_by, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      branchId,
      displayName,
      fromRevId,
      revId,
      sourceRev.pass1VersionId,
      ydocState,
      author,
      now,
      "active",
    );

    const sourcePass1 = this.getPass1Version(sourceRev.pass1VersionId);
    this.setBranchBaseHashes(branchId, sourcePass1?.baseHashes ?? this.getBasePublishFileHashes());

    return {
      branch: {
        id: branchId,
        name: displayName,
        baseRevisionId: fromRevId,
        headRevisionId: revId,
        pass1VersionId: sourceRev.pass1VersionId,
        createdBy: author,
        createdAt: now,
        status: "active",
      },
      revision: {
        id: revId,
        parentId: fromRevId,
        branchId,
        pass1VersionId: sourceRev.pass1VersionId,
        kind: "branch",
        authors: [author],
        message,
        stats,
        restoredFrom: null,
        createdAt: now,
      },
    };
  }

  /**
   * Export a branch (or exact historical revision) for `prozen pull`, including base publish files
   * for 3-way merging, author audit trail, anchored comments, and deduplicated `blobs` + `revisionChain`
   * for DAG-preserving multi-commit replay.
   */
  public exportForPull(
    options: { branchId?: string; revId?: string; sinceRev?: string } = {},
  ): PullExportResult {
    const baseFiles = this.getBasePublishFiles();
    const allRevs = this.listRevisions();
    const revById = new Map(allRevs.map((r) => [r.id, r]));

    const collectLineage = (tipRevId: string): RelayRevisionSummary[] => {
      const chain: RelayRevisionSummary[] = [];
      const seen = new Set<string>();
      let cur: string | null = tipRevId;
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const r = revById.get(cur);
        if (!r) break;
        chain.push(r);
        cur = r.parentId;
      }
      chain.reverse();
      return chain;
    };

    const buildChainAndBlobs = (
      lineage: RelayRevisionSummary[],
    ): { blobs: Record<string, string>; revisionChain: PullExportRevisionEntry[] } => {
      let sliced = lineage;
      if (options.sinceRev) {
        const sinceIdx = lineage.findIndex((r) => r.id === options.sinceRev);
        if (sinceIdx >= 0) {
          // Include the `sinceRev` anchor itself so the client has exact prevFiles for the first step
          sliced = lineage.slice(sinceIdx);
        }
      }

      const blobs: Record<string, string> = {};
      const revisionChain: PullExportRevisionEntry[] = [];
      for (const r of sliced) {
        const fileHashes = this.getRevisionFileHashes(r.id);
        for (const digest of Object.values(fileHashes)) {
          if (!(digest in blobs)) {
            const rows = this.sql.exec<{ content: string }>(
              "SELECT content FROM blobs WHERE sha256 = ?",
              digest,
            );
            blobs[digest] = rows[0]?.content ?? "";
          }
        }
        revisionChain.push({
          id: r.id,
          parentId: r.parentId,
          branchId: r.branchId,
          kind: r.kind,
          message: r.message,
          authors: r.authors,
          createdAt: r.createdAt,
          restoredFrom: r.restoredFrom,
          fileHashes,
        });
      }
      return { blobs, revisionChain };
    };

    if (options.revId) {
      const rev = this.getRevisionSummary(options.revId);
      if (!rev) throw new Error(`Unknown revision: ${options.revId}`);
      const lineage = collectLineage(rev.id);
      const authors = Array.from(new Set(lineage.flatMap((r) => r.authors)));
      const { blobs, revisionChain } = buildChainAndBlobs(lineage);
      return {
        sessionId: this.getSessionId(),
        rootFile: this.getRootFile(),
        branchId: rev.branchId,
        revisionId: rev.id,
        pass1VersionId: rev.pass1VersionId,
        knitrInlineR: this.getKnitrInlineR(),
        baseFiles,
        currentFiles: this.getRevisionFiles(rev.id),
        authors,
        revisions: lineage,
        comments: [],
        blobs,
        revisionChain,
      };
    }

    const branchId = options.branchId ?? "main";
    const branch = this.getBranch(branchId);
    if (!branch) throw new Error(`Unknown branch: ${branchId}`);

    // Flush any pending auto-checkpoint so revision lineage captures all live edits
    this.createCheckpoint(branchId, { kind: "auto" });
    const latestBranch = this.getBranch(branchId)!;
    const rt = this.getOrLoadBranchRuntime(branchId);
    const lineage = collectLineage(latestBranch.headRevisionId);
    const authors = Array.from(
      new Set([...lineage.flatMap((r) => r.authors), ...rt.pendingAuthors]),
    );
    const { blobs, revisionChain } = buildChainAndBlobs(lineage);

    return {
      sessionId: this.getSessionId(),
      rootFile: this.getRootFile(),
      branchId: latestBranch.id,
      revisionId: latestBranch.headRevisionId,
      pass1VersionId: latestBranch.pass1VersionId,
      knitrInlineR: this.getKnitrInlineR(),
      baseFiles,
      currentFiles: extractFilesFromYDoc(rt.doc),
      authors,
      revisions: lineage,
      comments: listAnchoredComments(rt.doc),
      blobs,
      revisionChain,
    };
  }

  /**
   * Look up the latest live Yjs Awareness state (name, color, active editing block)
   * reported by a connected peer on `branchId`.
   */
  public getPeerAwarenessState(branchId: string, sender: unknown): ProzenAwarenessState | null {
    const rt = this.runtimes.get(branchId);
    if (!rt) return null;
    const ids = rt.clientAwarenessIds.get(sender);
    if (!ids) return null;
    for (const clientId of ids) {
      const st = rt.awareness.getStates().get(clientId) as ProzenAwarenessState | undefined;
      if (st) return st;
    }
    return null;
  }

  public close(): void {
    for (const rt of this.runtimes.values()) {
      rt.awareness.destroy();
      rt.doc.destroy();
    }
    this.runtimes.clear();
  }
}
