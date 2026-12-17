import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, posix, relative, resolve } from "node:path";
import {
  type BranchAccessScope,
  type CollaboratorPermissionOverride,
  type CommentPermissionLevel,
  type FileDiffStats,
  type ProzenCommentAnchor,
  type PullExportRevisionEntry,
  type RelayBranchInfo,
  type RelayHistoryPayload,
  type RelayRevisionSummary,
  type RelaySessionIndexEntry,
  computeFileDiffStats,
  computeUnifiedDiff,
  isSafeWatchedFilePath,
  normalizeBranchScope,
  normalizeLineEndings,
  shortHash,
  threeWayMergeText,
  validateProseOnlyFiles,
} from "@prozen/shared";
import { LUA_FILTER_SOURCE } from "./assets.ts";
import { canonicalPath } from "./lockfile.ts";
import { extractManifest, extractProjectManifests } from "./manifest.ts";
import {
  type ResolvedRelayConnection,
  getProzenConfigDir,
  normalizeRelayUrl,
  resolveEffectiveRelayConnection,
} from "./relay-config.ts";
import {
  type CacheLocation,
  cleanupPathsList,
  inspectQuartoProject,
  isMultiPageProjectType,
  runFullQuartoProjectRender,
  runFullQuartoRender,
  runQuartoPass1,
  runQuartoProjectPass1,
  toPosixRel,
} from "./quarto.ts";

/**
 * Host-side CLI client for Prozen's air-gapped remote collaboration relay:
 *   - `prozen publish` (initial Pass-1 publish creating a new collaborative session)
 *   - `prozen update` (refresh Pass-1 HTML/computations on an existing session, preserving collaborator prose)
 *   - `prozen pull` (defense-in-depth local prose-only guard + 3-way merge + optional `--jj`)
 *   - `prozen log` (ASCII revision DAG & branch tree)
 *   - `prozen revoke` / `prozen restore` (invalidate or re-enable a shared session on the relay)
 */

export interface RelayConnectionConfig {
  relayUrl: string;
  hostToken: string;
  headers?: Record<string, string>;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

export interface PublishedSessionRecord {
  sessionId: string;
  relayUrl: string;
  rootFile: string;
  docDir: string;
  serveRoot?: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  revoked?: boolean;
  revokedAt?: string;
  editToken?: string;
  commentToken?: string;
  viewToken?: string;
  /** Last pulled remote revision ID per branch (for incremental multi-commit `prozen pull`) */
  lastPulledRevByBranch?: Record<string, string>;
  /** Map of remote Prozen revision ID -> local git/jj commit ID materialized during pull */
  pulledRevCommits?: Record<string, string>;
}

export interface PublishedRegistry {
  version: 2;
  /** Keyed by `sessionId` (auto-migrated from v1 `canonRoot`-keyed registries) */
  sessions: Record<string, PublishedSessionRecord>;
}

export interface ListedRelaySession {
  sessionId: string;
  relayUrl: string;
  shareUrl: string;
  rootFile: string;
  title?: string;
  status: "active" | "revoked" | "expired";
  revoked: boolean;
  expiresAt?: string | null;
  branchCount?: number;
  updatedAt: string;
  source: "local+remote" | "local" | "remote";
  hasTokens: boolean;
}

export interface ListSessionsOptions {
  relay?: Partial<RelayConnectionConfig>;
  localOnly?: boolean;
  configDir?: string;
}

export interface RestoreSessionOptions {
  target: string;
  relay?: Partial<RelayConnectionConfig>;
  expiresAt?: string | null;
  configDir?: string;
}

export interface RestoreSessionResult {
  sessionId: string;
  relayUrl: string;
  shareUrl: string;
  editUrl?: string;
  commentUrl?: string;
  viewUrl?: string;
  restored: boolean;
}

export interface CollectedAsset {
  key: string;
  absPath: string;
  sha256: string;
  contentType: string;
  size: number;
}

export interface CollectAssetsResult {
  html: string;
  assets: Record<string, CollectedAsset>;
}

export interface RelayAccessInput {
  hostEmail?: string;
  editors?: string[];
  commenters?: string[];
  viewers?: string[];
  editToken?: string;
  commentToken?: string;
  viewToken?: string;
  requireToken?: boolean;
  expiresAt?: string | null;
  commenterBranches?: BranchAccessScope;
  commenterHistory?: boolean;
  commenterCommentLevel?: CommentPermissionLevel;
  viewerBranches?: BranchAccessScope;
  viewerHistory?: boolean;
  collaboratorPermissions?: Record<string, CollaboratorPermissionOverride>;
}

export interface ParsedCollaboratorGrant {
  email: string;
  role?: "editor" | "commenter" | "viewer";
  override: CollaboratorPermissionOverride;
}

export interface RelayAccessPolicyData {
  hostEmail?: string;
  editors: string[];
  commenters: string[];
  viewers: string[];
  editToken?: string;
  commentToken?: string;
  viewToken?: string;
  requireToken?: boolean;
  expiresAt?: string | null;
  revoked?: boolean;
  commenterBranches?: BranchAccessScope;
  commenterHistory?: boolean;
  commenterCommentLevel?: CommentPermissionLevel;
  viewerBranches?: BranchAccessScope;
  viewerHistory?: boolean;
  collaboratorPermissions?: Record<string, CollaboratorPermissionOverride>;
}

export interface RelayAccessInfo {
  sessionId: string;
  relayUrl: string;
  accessPolicy: RelayAccessPolicyData;
  branches: RelayBranchInfo[];
  summary?: RelaySessionIndexEntry;
}

export interface UpdateRelayAccessOptions {
  target: string;
  relay?: Partial<RelayConnectionConfig>;
  configDir?: string;
  hostEmail?: string;
  editors?: string[];
  commenters?: string[];
  viewers?: string[];
  addEditors?: string[];
  addCommenters?: string[];
  addViewers?: string[];
  removeEmails?: string[];
  requireToken?: boolean;
  expiresAt?: string | null;
  commenterBranches?: BranchAccessScope;
  commenterHistory?: boolean;
  commenterCommentLevel?: CommentPermissionLevel;
  viewerBranches?: BranchAccessScope;
  viewerHistory?: boolean;
  grants?: ParsedCollaboratorGrant[];
  resetGrants?: string[];
}

export function parseBranchScopeSpec(raw: string): BranchAccessScope {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid branch scope "${raw}" (expected: main, all, or comma/plus-separated branch names)`);
  }
  const lower = trimmed.toLowerCase();
  if (lower === "all" || lower === "*") return "all";
  if (lower === "main") return "main";
  const parts = Array.from(
    new Set(
      trimmed
        .split(/[,+|]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
  if (parts.length === 0) {
    throw new Error(`Invalid branch scope "${raw}"`);
  }
  return normalizeBranchScope(parts, "main");
}

export function parseCommentLevelSpec(raw: string): CommentPermissionLevel {
  const norm = raw.trim().toLowerCase();
  if (norm === "none" || norm === "own" || norm === "resolve" || norm === "moderate") {
    return norm;
  }
  throw new Error(
    `Invalid comment privilege level "${raw}" (expected: none, own, resolve, or moderate)`,
  );
}

/**
 * Parse a per-collaborator `--grant <email>:<rule1>[,<rule2>,...]` specification.
 *
 * Supported tokens in `<rules>`:
 * - Role (optional): `editor`, `commenter`, `viewer`
 * - History: `history`, `no-history`, `history=true|false`
 * - Branches: `main-only`, `all-branches`, `branches=main|all|<b1+b2>`
 * - Comment level: `none`, `own`, `resolve`, `moderate`, `no-comments`, `comments=<level>`
 */
export function parseCollaboratorGrantSpec(raw: string): ParsedCollaboratorGrant {
  const colonIdx = raw.indexOf(":");
  if (colonIdx <= 0 || colonIdx === raw.length - 1) {
    throw new Error(
      `Invalid --grant "${raw}". Expected "<email>:<rules>" (e.g. bob@uni.edu:all-branches,resolve or carol@uni.edu:branches=main+draft-1,no-history).`,
    );
  }
  const email = raw.slice(0, colonIdx).trim().toLowerCase();
  if (!email || !email.includes("@")) {
    throw new Error(`Invalid collaborator email in --grant "${raw}"`);
  }

  const ruleText = raw.slice(colonIdx + 1).trim();
  const tokens = ruleText
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error(`Missing rules in --grant "${raw}"`);
  }

  let role: "editor" | "commenter" | "viewer" | undefined;
  const override: CollaboratorPermissionOverride = {};

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower === "editor" || lower === "commenter" || lower === "viewer") {
      role = lower;
    } else if (lower === "history" || lower === "history=true" || lower === "history=on" || lower === "history=yes") {
      override.canViewHistory = true;
    } else if (
      lower === "no-history" ||
      lower === "history=false" ||
      lower === "history=off" ||
      lower === "history=no"
    ) {
      override.canViewHistory = false;
    } else if (lower === "all-branches" || lower === "branches=all" || lower === "branches=*") {
      override.branches = "all";
    } else if (lower === "main-only" || lower === "branches=main") {
      override.branches = "main";
    } else if (lower.startsWith("branches=") || lower.startsWith("branch=")) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      override.branches = parseBranchScopeSpec(val);
    } else if (
      lower.startsWith("comments=") ||
      lower.startsWith("comment=") ||
      lower.startsWith("level=")
    ) {
      const val = tok.slice(tok.indexOf("=") + 1).trim();
      override.commentLevel = parseCommentLevelSpec(val);
    } else if (lower === "no-comments" || lower === "none") {
      override.commentLevel = "none";
    } else if (lower === "own" || lower === "resolve" || lower === "moderate") {
      override.commentLevel = lower;
    } else {
      throw new Error(
        `Unknown rule "${tok}" in --grant "${raw}". Valid rules: editor|commenter|viewer, history|no-history, main-only|all-branches|branches=<b1+b2>, comments=none|own|resolve|moderate (use '+' between multiple branch names).`,
      );
    }
  }

  if (!role && Object.keys(override).length === 0) {
    throw new Error(`No valid rules found in --grant "${raw}"`);
  }

  return { email, role, override };
}

export interface Pass1RenderOptions {
  reuseHtmlPath?: string;
  /** Reuse an already rendered Quarto website/book output directory (`_site` / `_book`) */
  reuseSiteDir?: string;
  /** Control multi-page Quarto project mode ("auto" | "project" | "single") */
  projectMode?: "auto" | "project" | "single";
  forceRender?: boolean;
  fullRender?: boolean;
  renderCmd?: string;
  useCache?: boolean;
  cacheLoc?: CacheLocation;
  quartoBin?: string;
  extraQuartoArgs?: string[];
  onLog?: (line: string) => void;
}

export interface PublishToRelayOptions extends Pass1RenderOptions {
  docPath: string;
  relay?: Partial<RelayConnectionConfig>;
  sessionId?: string;
  createNew?: boolean;
  title?: string;
  message?: string;
  access?: RelayAccessInput;
  generateTokens?: boolean;
  configDir?: string;
}

export interface UpdateRelaySessionOptions extends Pass1RenderOptions {
  /** Target `.qmd` file path or existing `sessionId` from `prozen ls` */
  target: string;
  /** Optional explicit `.qmd` path when `target` is a sessionId or moved file */
  docPath?: string;
  /** Optional explicit session ID override when a `.qmd` file has multiple sessions */
  sessionId?: string;
  relay?: Partial<RelayConnectionConfig>;
  title?: string;
  message?: string;
  branchId?: string;
  updateAllBranches?: boolean;
  overwriteProse?: boolean;
  overwriteAllBranches?: boolean;
  configDir?: string;
}

export interface PublishToRelayResult {
  sessionId: string;
  mode: "created" | "updated";
  relayUrl: string;
  shareUrl: string;
  editUrl?: string;
  commentUrl?: string;
  viewUrl?: string;
  pass1VersionId: string;
  revision: RelayRevisionSummary;
  updatedBranches?: string[];
  overwrittenBranches?: string[];
  removedFiles?: Array<{ branchId: string; files: string[] }>;
  conflicts?: Array<{ branchId: string; file: string; conflictCount: number }>;
  staleFilesByBranch?: Record<string, string[]>;
  uploadedAssets: number;
  skippedAssets: number;
  totalAssets: number;
  watchedFiles: string[];
}

export type UpdateRelaySessionResult = PublishToRelayResult;

export interface PullExportResponse {
  sessionId: string;
  rootFile: string;
  branchId: string;
  revisionId: string;
  pass1VersionId: string;
  knitrInlineR?: boolean;
  baseFiles: Record<string, string>;
  currentFiles: Record<string, string>;
  authors: string[];
  revisions: RelayRevisionSummary[];
  comments: ProzenCommentAnchor[];
  blobs?: Record<string, string>;
  revisionChain?: PullExportRevisionEntry[];
}

export type PullReplayMode = "replay" | "all-revisions" | "squash";

export interface ReplayStep {
  revisionId: string;
  coveredRevIds: string[];
  parentRevId: string | null;
  branchId: string;
  kind: PullExportRevisionEntry["kind"];
  message: string;
  authors: string[];
  createdAt: string;
  prevFiles: Record<string, string>;
  nextFiles: Record<string, string>;
}

export interface ReplayPlan {
  anchorRevId: string | null;
  anchorAliases: string[];
  steps: ReplayStep[];
}

export interface PulledFileSummary {
  file: string;
  absPath: string;
  changed: boolean;
  hasConflicts: boolean;
  conflictCount: number;
  stats: FileDiffStats;
  diff: string;
}

export interface PullFromRelayOptions {
  target: string;
  relay?: Partial<RelayConnectionConfig>;
  branchId?: string;
  revId?: string;
  dryRun?: boolean;
  allowUnsafe?: boolean;
  createJjChange?: boolean;
  createGitCommit?: boolean;
  /** Legacy single-commit squash behavior (default: false -> replay named checkpoints 1:1) */
  squash?: boolean;
  /** Replay every revision including auto checkpoints (default: false -> fold auto into named) */
  allRevisions?: boolean;
  configDir?: string;
  onLog?: (line: string) => void;
}

export interface PullFromRelayResult {
  sessionId: string;
  branchId: string;
  revisionId: string;
  rootFile: string;
  docDir: string;
  authors: string[];
  revisions: RelayRevisionSummary[];
  comments: ProzenCommentAnchor[];
  files: PulledFileSummary[];
  changedFiles: string[];
  conflictedFiles: string[];
  wroteFiles: boolean;
  jjChangeCreated: boolean;
  gitCommitCreated: boolean;
  replayedCommits?: number;
  conflictedRevisionId?: string;
}

export interface PullAllBranchesOptions {
  target: string;
  relay?: Partial<RelayConnectionConfig>;
  dryRun?: boolean;
  allowUnsafe?: boolean;
  /** Explicitly choose `"jj"` (jj bookmarks) or `"git"` (git branches); omit to auto-detect */
  vcs?: "jj" | "git";
  /** Prefix for created jj bookmarks / git branches (default: `"prozen/"`) */
  branchPrefix?: string;
  /** Legacy single-commit squash behavior per branch */
  squash?: boolean;
  /** Replay every revision including auto checkpoints */
  allRevisions?: boolean;
  configDir?: string;
  onLog?: (line: string) => void;
}

export interface PulledBranchEntry {
  branchId: string;
  vcsBranch: string;
  revisionId: string;
  authors: string[];
  comments: ProzenCommentAnchor[];
  files: PulledFileSummary[];
  changedFiles: string[];
  conflictedFiles: string[];
  replayedCommits?: number;
  conflictedRevisionId?: string;
}

export interface PullAllBranchesResult {
  sessionId: string;
  rootFile: string;
  docDir: string;
  vcs: "jj" | "git" | "none";
  wroteVcs: boolean;
  branches: PulledBranchEntry[];
}

export interface FetchLogOptions {
  target: string;
  relay?: Partial<RelayConnectionConfig>;
  configDir?: string;
}

export interface RevokeSessionOptions {
  target: string;
  relay?: Partial<RelayConnectionConfig>;
  configDir?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
};

export function guessAssetContentType(filePath: string): string {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateRandomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function makeSessionSlug(docPath: string): string {
  const base = basename(docPath, extname(docPath))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return `${base || "doc"}-${generateRandomHex(4)}`;
}

/**
 * Parse a human TTL like `"7d"`, `"24h"`, `"30m"`, or an ISO date into an ISO timestamp.
 */
export function parseExpiresSpec(spec: string, nowMs = Date.now()): string {
  const trimmed = spec.trim();
  const rel = trimmed.match(/^(\d+)\s*([smhdw])$/i);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult =
      unit === "s"
        ? 1000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : unit === "d"
              ? 86_400_000
              : 7 * 86_400_000;
    return new Date(nowMs + amount * mult).toISOString();
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --expires value: "${spec}" (expected e.g. 7d, 24h, or ISO timestamp)`);
  }
  return new Date(parsed).toISOString();
}

// --- Published Session Registry (`~/.config/prozen/published.json`) ---

export function getPublishedRegistryPath(configDir?: string): string {
  return join(getProzenConfigDir(configDir), "published.json");
}

export function readPublishedRegistry(configDir?: string): PublishedRegistry {
  const regPath = getPublishedRegistryPath(configDir);
  if (!existsSync(regPath)) {
    return { version: 2, sessions: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(regPath, "utf8")) as {
      version?: number;
      sessions?: Record<string, PublishedSessionRecord>;
    };
    if (raw && raw.sessions && typeof raw.sessions === "object") {
      const normalized: Record<string, PublishedSessionRecord> = {};
      for (const rec of Object.values(raw.sessions)) {
        if (!rec || typeof rec.sessionId !== "string" || !rec.sessionId) continue;
        normalized[rec.sessionId] = rec;
      }
      return { version: 2, sessions: normalized };
    }
  } catch {
    // Corrupted registry — treat as empty
  }
  return { version: 2, sessions: {} };
}

function writePublishedRegistry(reg: PublishedRegistry, configDir?: string): void {
  const regPath = getPublishedRegistryPath(configDir);
  mkdirSync(dirname(regPath), { recursive: true });
  const tmpPath = `${regPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({ version: 2, sessions: reg.sessions }, null, 2), "utf8");
  renameSync(tmpPath, regPath);
}

export function savePublishedSession(record: PublishedSessionRecord, configDir?: string): void {
  const reg = readPublishedRegistry(configDir);
  const canonRoot = record.rootFile ? canonicalPath(record.rootFile) : "";
  reg.sessions[record.sessionId] = {
    ...record,
    relayUrl: normalizeRelayUrl(record.relayUrl),
    rootFile: canonRoot,
    docDir: record.docDir ? canonicalPath(record.docDir) : "",
    serveRoot: record.serveRoot ? canonicalPath(record.serveRoot) : undefined,
  };
  writePublishedRegistry(reg, configDir);
}

export function removePublishedSession(sessionIdOrDocPath: string, configDir?: string): boolean {
  const reg = readPublishedRegistry(configDir);
  let removed = false;
  const maybeCanon = existsSync(sessionIdOrDocPath) ? canonicalPath(sessionIdOrDocPath) : null;
  for (const [k, rec] of Object.entries(reg.sessions)) {
    if (
      k === sessionIdOrDocPath ||
      rec.sessionId === sessionIdOrDocPath ||
      (maybeCanon && rec.rootFile === maybeCanon)
    ) {
      delete reg.sessions[k];
      removed = true;
    }
  }
  if (removed) {
    writePublishedRegistry(reg, configDir);
  }
  return removed;
}

export function removePublishedSessionsByRelayUrl(relayUrl: string, configDir?: string): number {
  const target = normalizeRelayUrl(relayUrl);
  if (!target) return 0;
  const reg = readPublishedRegistry(configDir);
  let removedCount = 0;
  for (const [k, rec] of Object.entries(reg.sessions)) {
    if (normalizeRelayUrl(rec.relayUrl) === target) {
      delete reg.sessions[k];
      removedCount++;
    }
  }
  if (removedCount > 0) {
    writePublishedRegistry(reg, configDir);
  }
  return removedCount;
}

export function findPublishedSessionsForTarget(
  sessionIdOrDocPath: string,
  configDir?: string,
): PublishedSessionRecord[] {
  const reg = readPublishedRegistry(configDir);
  const entries = Object.values(reg.sessions);

  // 1. Exact sessionId match is always unique
  const byId = reg.sessions[sessionIdOrDocPath] ?? entries.find((e) => e.sessionId === sessionIdOrDocPath);
  if (byId) return [byId];

  // 2. Canonical file/project path match (may return multiple instances if published multiple times)
  const resolved = resolve(sessionIdOrDocPath);
  const canon = canonicalPath(resolved);
  const isDir = existsSync(resolved) && statSync(resolved).isDirectory();
  const dirConfigCandidates = isDir
    ? [
        canonicalPath(join(resolved, "_quarto.yml")),
        canonicalPath(join(resolved, "_quarto.yaml")),
      ]
    : [];
  return entries
    .filter(
      (e) =>
        (e.rootFile &&
          (e.rootFile === canon ||
            e.rootFile === resolved ||
            dirConfigCandidates.includes(e.rootFile))) ||
        (isDir && e.docDir && (canonicalPath(e.docDir) === canon || resolve(e.docDir) === resolved)),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function findPublishedSession(
  sessionIdOrDocPath: string,
  configDir?: string,
): PublishedSessionRecord | null {
  const matches = findPublishedSessionsForTarget(sessionIdOrDocPath, configDir);
  return matches[0] ?? null;
}

function formatAmbiguousSessionsError(
  target: string,
  matches: PublishedSessionRecord[],
  commandHint: string,
): Error {
  const lines = [
    `Multiple Prozen sessions exist for "${target}" (${matches.length} instances):`,
    ...matches.map(
      (m) =>
        `  • ${m.sessionId} [${m.revoked ? "revoked" : "active"}] (${m.relayUrl})`,
    ),
    `Run 'prozen ls' and pass the specific session ID instead (e.g. '${commandHint.replace("<id>", matches[0]!.sessionId)}').`,
  ];
  return new Error(lines.join("\n"));
}

// --- Allowlisted Referenced Pass-1 Asset Collector ---

function isWithinDir(targetAbs: string, rootAbs: string): boolean {
  let realTarget = targetAbs;
  let realRoot = rootAbs;
  try {
    realTarget = realpathSync(targetAbs);
  } catch {
    realTarget = resolve(targetAbs);
  }
  try {
    realRoot = realpathSync(rootAbs);
  } catch {
    realRoot = resolve(rootAbs);
  }
  return realTarget === realRoot || realTarget.startsWith(realRoot + "/") || realTarget.startsWith(realRoot + "\\");
}

function isLocalAssetUrl(rawUrl: string): boolean {
  const t = rawUrl.trim();
  if (!t) return false;
  if (
    t.startsWith("#") ||
    t.startsWith("data:") ||
    t.startsWith("mailto:") ||
    t.startsWith("tel:") ||
    t.startsWith("javascript:") ||
    t.startsWith("http://") ||
    t.startsWith("https://") ||
    t.startsWith("//") ||
    t.startsWith("/__prozen/")
  ) {
    return false;
  }
  return true;
}

function resolveReferencedFile(
  relPath: string,
  roots: { cacheDir: string | null; docDir: string; projectDir: string; serveRoot: string },
): { absPath: string; matchedRoot: string } | null {
  const cleanRel = relPath.replace(/^\/+/, "");
  const orderedRoots: Array<{ dir: string; boundary: string }> = [];
  if (roots.cacheDir) {
    orderedRoots.push({ dir: resolve(roots.cacheDir), boundary: resolve(roots.cacheDir) });
  }
  orderedRoots.push({ dir: resolve(roots.docDir), boundary: resolve(roots.serveRoot) });
  if (resolve(roots.projectDir) !== resolve(roots.docDir)) {
    orderedRoots.push({ dir: resolve(roots.projectDir), boundary: resolve(roots.serveRoot) });
  }
  if (resolve(roots.serveRoot) !== resolve(roots.projectDir) && resolve(roots.serveRoot) !== resolve(roots.docDir)) {
    orderedRoots.push({ dir: resolve(roots.serveRoot), boundary: resolve(roots.serveRoot) });
  }

  for (const { dir, boundary } of orderedRoots) {
    const candidate = resolve(dir, cleanRel);
    if (!isWithinDir(candidate, boundary)) continue;
    try {
      const st = statSync(candidate);
      if (st.isFile()) {
        return { absPath: candidate, matchedRoot: boundary };
      }
    } catch {
      // Not present under this root
    }
  }
  return null;
}

/**
 * Scan Pass-1 HTML for local static assets (images, CSS, JS, fonts, SVG, etc.), resolve ONLY
 * files safely within allowed roots, compute SHA-256 hashes, and normalize any `../` paths
 * into clean relay keys so the remote relay only ever stores and serves explicitly referenced
 * Pass-1 assets.
 */
export async function collectReferencedPass1Assets(
  htmlContent: string,
  roots: { cacheDir: string | null; docDir: string; projectDir: string; serveRoot: string },
): Promise<CollectAssetsResult> {
  const assets: Record<string, CollectedAsset> = {};
  const seenAbsToKey = new Map<string, string>();
  const cssQueue: Array<{ absPath: string; key: string }> = [];

  const registerFile = async (absPath: string, preferredKey: string): Promise<string> => {
    const existing = seenAbsToKey.get(absPath);
    if (existing) {
      if (!(preferredKey in assets)) {
        assets[preferredKey] = { ...assets[existing]!, key: preferredKey };
      }
      return preferredKey;
    }

    const bytes = new Uint8Array(readFileSync(absPath));
    const sha256 = await sha256BytesHex(bytes);
    const contentType = guessAssetContentType(absPath);
    const entry: CollectedAsset = {
      key: preferredKey,
      absPath,
      sha256,
      contentType,
      size: bytes.byteLength,
    };
    assets[preferredKey] = entry;
    seenAbsToKey.set(absPath, preferredKey);

    if (extname(absPath).toLowerCase() === ".css") {
      cssQueue.push({ absPath, key: preferredKey });
    }
    return preferredKey;
  };

  // Pass 1: find all attribute references in HTML
  const attrRegex = /(\b(?:src|href|poster|data-src)\s*=\s*)(["'])([^"']+)\2/gi;
  const matches: Array<{
    start: number;
    end: number;
    prefix: string;
    quote: string;
    rawUrl: string;
  }> = [];

  let m: RegExpExecArray | null;
  while ((m = attrRegex.exec(htmlContent)) !== null) {
    matches.push({
      start: m.index,
      end: m.index + m[0].length,
      prefix: m[1]!,
      quote: m[2]!,
      rawUrl: m[3]!,
    });
  }

  let outHtml = "";
  let cursor = 0;

  for (const hit of matches) {
    outHtml += htmlContent.slice(cursor, hit.start);
    cursor = hit.end;

    if (!isLocalAssetUrl(hit.rawUrl)) {
      outHtml += `${hit.prefix}${hit.quote}${hit.rawUrl}${hit.quote}`;
      continue;
    }

    const splitIdx = hit.rawUrl.search(/[?#]/);
    const pathPart = splitIdx === -1 ? hit.rawUrl : hit.rawUrl.slice(0, splitIdx);
    const suffix = splitIdx === -1 ? "" : hit.rawUrl.slice(splitIdx);
    let decoded = pathPart;
    try {
      decoded = decodeURIComponent(pathPart);
    } catch {
      // Keep raw
    }

    // Do not try to bundle `.html` navigation links or `.qmd` source links as static assets
    const ext = extname(decoded).toLowerCase();
    if (!ext || ext === ".qmd" || ext === ".html" || ext === ".htm") {
      outHtml += `${hit.prefix}${hit.quote}${hit.rawUrl}${hit.quote}`;
      continue;
    }

    const resolved = resolveReferencedFile(decoded, roots);
    if (!resolved) {
      outHtml += `${hit.prefix}${hit.quote}${hit.rawUrl}${hit.quote}`;
      continue;
    }

    const stripped = decoded.replace(/^\.\//, "").replace(/^\/+/, "");
    const normalized = posix.normalize(stripped);
    let relayKey: string;
    let rewrittenUrl = hit.rawUrl;

    if (normalized.startsWith("..") || normalized.includes("/../") || normalized === "..") {
      // Safely rewrite parent-traversing relative paths (`../../figs/a.png`) into `__ext/...`
      const relFromServe = toPosixRel(roots.serveRoot, resolved.absPath);
      if (!relFromServe.startsWith("..") && !relFromServe.startsWith("/")) {
        relayKey = `__ext/${relFromServe}`;
      } else {
        relayKey = `__ext/${shortHash(resolved.absPath)}/${basename(resolved.absPath)}`;
      }
      const encoded = relayKey
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      rewrittenUrl = `${encoded}${suffix}`;
    } else {
      relayKey = normalized;
    }

    await registerFile(resolved.absPath, relayKey);
    outHtml += `${hit.prefix}${hit.quote}${rewrittenUrl}${hit.quote}`;
  }
  outHtml += htmlContent.slice(cursor);

  // Pass 2: recursively collect local `url(...)` fonts/images referenced inside bundled CSS files
  const visitedCss = new Set<string>();
  while (cssQueue.length > 0) {
    const cssItem = cssQueue.shift()!;
    if (visitedCss.has(cssItem.absPath)) continue;
    visitedCss.add(cssItem.absPath);

    let cssText = "";
    try {
      cssText = readFileSync(cssItem.absPath, "utf8");
    } catch {
      continue;
    }

    const cssDir = dirname(cssItem.absPath);
    const cssKeyDir = posix.dirname(cssItem.key);
    const urlRegex = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
    let u: RegExpExecArray | null;
    while ((u = urlRegex.exec(cssText)) !== null) {
      const rawCssUrl = u[2]!.trim();
      if (!isLocalAssetUrl(rawCssUrl)) continue;
      const splitIdx = rawCssUrl.search(/[?#]/);
      const pathPart = splitIdx === -1 ? rawCssUrl : rawCssUrl.slice(0, splitIdx);
      let decoded = pathPart;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        // Keep raw
      }
      if (!decoded || decoded.startsWith("/")) continue;

      const candidateAbs = resolve(cssDir, decoded);
      const allowed =
        (roots.cacheDir && isWithinDir(candidateAbs, roots.cacheDir)) ||
        isWithinDir(candidateAbs, roots.serveRoot);
      if (!allowed) continue;

      try {
        if (!statSync(candidateAbs).isFile()) continue;
      } catch {
        continue;
      }

      const relKey = posix.normalize(cssKeyDir === "." ? decoded : `${cssKeyDir}/${decoded}`);
      if (!relKey || relKey.startsWith("..") || relKey.startsWith("/")) continue;
      await registerFile(candidateAbs, relKey);
    }
  }

  return { html: outHtml, assets };
}

// --- Relay HTTP Helpers ---

function buildAdminHeaders(
  relay: RelayConnectionConfig,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(relay.headers ?? {}),
    Authorization: `Bearer ${relay.hostToken}`,
    ...(extra ?? {}),
  };
  if (relay.cfAccessClientId && relay.cfAccessClientSecret) {
    headers["CF-Access-Client-Id"] = relay.cfAccessClientId;
    headers["CF-Access-Client-Secret"] = relay.cfAccessClientSecret;
  }
  return headers;
}

async function uploadBlobIfMissing(
  relay: RelayConnectionConfig,
  sha256: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<boolean> {
  const url = `${normalizeRelayUrl(relay.relayUrl)}/admin/assets/${sha256}`;
  const headRes = await fetch(url, {
    method: "HEAD",
    headers: buildAdminHeaders(relay),
  });
  if (headRes.status === 200) {
    return false; // Already cached on relay
  }
  if (headRes.status !== 404) {
    throw new Error(`Asset check failed (${headRes.status}) for ${sha256}`);
  }

  const putRes = await fetch(url, {
    method: "PUT",
    headers: buildAdminHeaders(relay, { "Content-Type": contentType }),
    body: new Uint8Array(bytes),
  });
  if (!putRes.ok) {
    const body = await putRes.text().catch(() => "");
    throw new Error(`Asset upload failed (${putRes.status}): ${body}`);
  }
  return true;
}

function resolveRelayConfigForTarget(
  target: string,
  commandName: string,
  override?: Partial<RelayConnectionConfig>,
  configDir?: string,
): {
  sessionId: string;
  relay: RelayConnectionConfig;
  resolved: ResolvedRelayConnection;
  record: PublishedSessionRecord | null;
} {
  const matches = findPublishedSessionsForTarget(target, configDir);
  if (matches.length > 1) {
    throw formatAmbiguousSessionsError(target, matches, `prozen ${commandName} <id>`);
  }
  const record = matches[0] ?? null;
  const sessionId = record?.sessionId ?? target;
  const resolved = resolveEffectiveRelayConnection(
    {
      relayUrl: override?.relayUrl || record?.relayUrl,
      hostToken: override?.hostToken,
      headers: override?.headers,
      cfAccessClientId: override?.cfAccessClientId,
      cfAccessClientSecret: override?.cfAccessClientSecret,
    },
    configDir,
  );

  if (!resolved.relayUrl) {
    throw new Error(
      `Missing relay URL for "${target}". Pass --relay <url>, set PROZEN_RELAY_URL, or configure defaults with 'prozen relay config'.`,
    );
  }
  if (!resolved.hostToken) {
    throw new Error(
      "Missing host relay token. Pass --token <secret>, set PROZEN_RELAY_TOKEN, or run 'prozen relay config'.",
    );
  }

  return {
    sessionId,
    relay: {
      relayUrl: resolved.relayUrl,
      hostToken: resolved.hostToken,
      headers: resolved.headers,
    },
    resolved,
    record,
  };
}

export interface RelayHealthStatus {
  ok: boolean;
  relayUrl: string;
  httpStatus?: number;
  mode?: string;
  error?: string;
  provider?: string;
  hostEmail?: string;
  hasToken: boolean;
  headerNames: string[];
}

export async function checkRelayStatus(
  override?: Partial<RelayConnectionConfig>,
  configDir?: string,
): Promise<RelayHealthStatus> {
  const resolved = resolveEffectiveRelayConnection(override, configDir);
  if (!resolved.relayUrl) {
    return {
      ok: false,
      relayUrl: "",
      error: "No relay URL configured (run 'prozen relay config --url <url> --token <secret>')",
      provider: resolved.provider,
      hostEmail: resolved.hostEmail,
      hasToken: Boolean(resolved.hostToken),
      headerNames: Object.keys(resolved.headers),
    };
  }
  try {
    const res = await fetch(`${resolved.relayUrl}/health`, {
      method: "GET",
      headers: resolved.headers,
    });
    const text = await res.text();
    let mode: string | undefined;
    try {
      const parsed = JSON.parse(text) as { mode?: string };
      mode = parsed.mode;
    } catch {
      // Non-JSON response (e.g. Access login redirect HTML)
    }
    return {
      ok: res.ok && Boolean(mode),
      relayUrl: resolved.relayUrl,
      httpStatus: res.status,
      mode,
      error: res.ok && mode ? undefined : `Unexpected response (${res.status}) from /health`,
      provider: resolved.provider,
      hostEmail: resolved.hostEmail,
      hasToken: Boolean(resolved.hostToken),
      headerNames: Object.keys(resolved.headers),
    };
  } catch (err) {
    return {
      ok: false,
      relayUrl: resolved.relayUrl,
      error: err instanceof Error ? err.message : String(err),
      provider: resolved.provider,
      hostEmail: resolved.hostEmail,
      hasToken: Boolean(resolved.hostToken),
      headerNames: Object.keys(resolved.headers),
    };
  }
}

export interface CollectProjectAssetsResult {
  pagesHtml: Record<string, string>;
  assets: Record<string, CollectedAsset>;
}

/**
 * Collect and deduplicate all referenced static assets across every rendered HTML page
 * of a Quarto website/book project, plus optional `search.json` for Quarto's built-in search.
 */
export async function collectProjectPass1Assets(
  pagesHtml: Record<string, string>,
  roots: { siteDir: string; projectDir: string; serveRoot: string },
): Promise<CollectProjectAssetsResult> {
  const mergedAssets: Record<string, CollectedAsset> = {};
  const rewrittenPages: Record<string, string> = {};

  for (const [route, html] of Object.entries(pagesHtml)) {
    const pageRouteDir = posix.dirname(route);
    const pageSiteDir =
      pageRouteDir && pageRouteDir !== "." ? resolve(roots.siteDir, pageRouteDir) : resolve(roots.siteDir);
    const pageProjectDir =
      pageRouteDir && pageRouteDir !== "."
        ? resolve(roots.projectDir, pageRouteDir)
        : resolve(roots.projectDir);

    const collected = await collectReferencedPass1Assets(html, {
      cacheDir: pageSiteDir,
      docDir: pageProjectDir,
      projectDir: roots.projectDir,
      serveRoot: roots.serveRoot,
    });
    rewrittenPages[route] = collected.html;

    for (const [rawKey, info] of Object.entries(collected.assets)) {
      let canonicalKey = rawKey;
      // Normalize asset key relative to siteDir or projectDir so shared `site_libs/` deduplicate cleanly
      const relFromSite = toPosixRel(roots.siteDir, info.absPath);
      const relFromProj = toPosixRel(roots.projectDir, info.absPath);
      if (!relFromSite.startsWith("..") && !relFromSite.startsWith("/")) {
        canonicalKey = relFromSite;
      } else if (!relFromProj.startsWith("..") && !relFromProj.startsWith("/")) {
        canonicalKey = relFromProj;
      }
      if (!(canonicalKey in mergedAssets)) {
        mergedAssets[canonicalKey] = { ...info, key: canonicalKey };
      }
      if (rawKey !== canonicalKey && !(rawKey in mergedAssets)) {
        mergedAssets[rawKey] = info;
      }
    }
  }

  // Include Quarto's client-side `search.json` if generated in the site output directory
  const searchJsonPath = join(roots.siteDir, "search.json");
  if (existsSync(searchJsonPath) && statSync(searchJsonPath).isFile()) {
    const bytes = new Uint8Array(readFileSync(searchJsonPath));
    const sha256 = await sha256BytesHex(bytes);
    mergedAssets["search.json"] = {
      key: "search.json",
      absPath: searchJsonPath,
      sha256,
      contentType: "application/json; charset=utf-8",
      size: bytes.byteLength,
    };
  }

  return { pagesHtml: rewrittenPages, assets: mergedAssets };
}

// --- Shared Pass-1 Render & Content-Addressed Asset Upload Pipeline ---

interface PreparedPass1Bundle {
  rootRelFile: string;
  registryRootFile: string;
  defaultTitle: string;
  docDir: string;
  serveRoot: string;
  manifest: ReturnType<typeof extractManifest>;
  pages?: Record<string, { htmlSha256: string; manifest: ReturnType<typeof extractManifest> }>;
  defaultRoute?: string;
  files: Record<string, string>;
  htmlSha256: string;
  assetManifest: Record<string, { sha256: string; contentType: string }>;
  uploadedAssets: number;
  skippedAssets: number;
  totalAssets: number;
  watchedFiles: string[];
}

async function prepareAndUploadPass1Bundle(
  resolvedDoc: string,
  relay: RelayConnectionConfig,
  options: Pass1RenderOptions,
  actionLabel: "publish" | "update",
): Promise<PreparedPass1Bundle> {
  const isDir = existsSync(resolvedDoc) && statSync(resolvedDoc).isDirectory();
  const baseName = basename(resolvedDoc).toLowerCase();
  const isConfigFile = baseName === "_quarto.yml" || baseName === "_quarto.yaml";
  const project =
    options.projectMode === "single"
      ? null
      : inspectQuartoProject(resolvedDoc, { quartoBin: options.quartoBin });
  const useProjectMode =
    isDir ||
    isConfigFile ||
    options.projectMode === "project" ||
    Boolean(project && isMultiPageProjectType(project.projectType));

  if (useProjectMode) {
    if (!project) {
      throw new Error(`No _quarto.yml or _quarto.yaml found in or above: ${resolvedDoc}`);
    }
    if (options.fullRender) {
      options.onLog?.(`Running full project render before ${actionLabel} on ${project.projectDir}...`);
      await runFullQuartoProjectRender({
        projectDir: project.projectDir,
        renderCmd: options.renderCmd,
        quartoBin: options.quartoBin,
        extraQuartoArgs: options.extraQuartoArgs,
        onLog: options.onLog,
      });
    }

    const pass1 = await runQuartoProjectPass1({
      project,
      luaFilterContent: LUA_FILTER_SOURCE,
      extraQuartoArgs: options.extraQuartoArgs,
      quartoBin: options.quartoBin,
      useCache: options.useCache !== false,
      forceRender: options.forceRender,
      reuseSiteDir: options.reuseSiteDir,
      onLog: options.onLog,
    });

    try {
      const manifests = extractProjectManifests(
        pass1.projectShadow,
        pass1.pagesHtml,
        pass1.sidecars,
      );

      const files: Record<string, string> = {};
      for (const absQmd of pass1.projectShadow.watchedQmdFiles) {
        const rel = toPosixRel(project.projectDir, absQmd);
        files[rel] = normalizeLineEndings(readFileSync(absQmd, "utf8"));
      }

      const collected = await collectProjectPass1Assets(pass1.pagesHtml, {
        siteDir: pass1.siteDir,
        projectDir: project.projectDir,
        serveRoot: pass1.projectShadow.serveRoot,
      });

      // Upload every page HTML blob (content-addressed deduplication)
      const pagesPayload: Record<
        string,
        { htmlSha256: string; manifest: ReturnType<typeof extractManifest> }
      > = {};
      for (const route of pass1.projectShadow.pageOrder) {
        const htmlStr = collected.pagesHtml[route]!;
        const htmlBytes = new TextEncoder().encode(htmlStr);
        const pageSha = await sha256BytesHex(htmlBytes);
        await uploadBlobIfMissing(relay, pageSha, htmlBytes, "text/html; charset=utf-8");
        pagesPayload[route] = {
          htmlSha256: pageSha,
          manifest: manifests[route]!,
        };
      }

      // Deduplicate & upload shared static assets (e.g. site_libs/) once per SHA-256
      const uniqueBySha = new Map<string, CollectedAsset>();
      for (const asset of Object.values(collected.assets)) {
        if (!uniqueBySha.has(asset.sha256)) {
          uniqueBySha.set(asset.sha256, asset);
        }
      }

      let uploadedAssets = 0;
      let skippedAssets = 0;
      for (const asset of uniqueBySha.values()) {
        const bytes = new Uint8Array(readFileSync(asset.absPath));
        const uploaded = await uploadBlobIfMissing(relay, asset.sha256, bytes, asset.contentType);
        if (uploaded) uploadedAssets++;
        else skippedAssets++;
      }

      const assetManifest: Record<string, { sha256: string; contentType: string }> = {};
      for (const [key, info] of Object.entries(collected.assets)) {
        assetManifest[key] = { sha256: info.sha256, contentType: info.contentType };
      }

      const defaultRoute = pass1.projectShadow.defaultRoute;
      const defaultPage = pagesPayload[defaultRoute]!;
      const rootRelFile = project.configPath
        ? toPosixRel(project.projectDir, project.configPath)
        : "_quarto.yml";

      return {
        rootRelFile,
        registryRootFile: project.configPath ?? project.projectDir,
        defaultTitle: project.title ?? basename(project.projectDir),
        docDir: project.projectDir,
        serveRoot: pass1.projectShadow.serveRoot,
        manifest: defaultPage.manifest,
        pages: pagesPayload,
        defaultRoute,
        files,
        htmlSha256: defaultPage.htmlSha256,
        assetManifest,
        uploadedAssets,
        skippedAssets,
        totalAssets: Object.keys(assetManifest).length,
        watchedFiles: Object.keys(files),
      };
    } finally {
      cleanupPathsList(pass1.cleanupPaths);
    }
  }

  if (options.fullRender) {
    options.onLog?.(`Running full render before ${actionLabel} on ${resolvedDoc}...`);
    await runFullQuartoRender({
      rootPath: resolvedDoc,
      renderCmd: options.renderCmd,
      quartoBin: options.quartoBin,
      extraQuartoArgs: options.extraQuartoArgs,
      onLog: options.onLog,
    });
  }

  const pass1 = await runQuartoPass1({
    rootPath: resolvedDoc,
    luaFilterContent: LUA_FILTER_SOURCE,
    extraQuartoArgs: options.extraQuartoArgs,
    quartoBin: options.quartoBin,
    cacheLoc: options.cacheLoc ?? "tmp",
    useCache: options.useCache !== false,
    forceRender: options.forceRender,
    reuseHtmlPath: options.reuseHtmlPath,
    onLog: options.onLog,
  });

  try {
    const manifest = extractManifest(pass1.shadow, pass1.htmlContent, pass1.sidecar);

    // Read all watched `.qmd` files normalized to LF
    const files: Record<string, string> = {};
    for (const absQmd of pass1.shadow.watchedQmdFiles) {
      const rel = toPosixRel(pass1.shadow.docDir, absQmd);
      files[rel] = normalizeLineEndings(readFileSync(absQmd, "utf8"));
    }

    // Collect ONLY referenced Pass-1 static assets
    const collected = await collectReferencedPass1Assets(pass1.htmlContent, {
      cacheDir: pass1.cacheDir,
      docDir: pass1.shadow.docDir,
      projectDir: pass1.shadow.projectDir,
      serveRoot: pass1.shadow.serveRoot,
    });

    // Upload Pass-1 HTML blob + referenced asset blobs (content-addressed deduplication!)
    const htmlBytes = new TextEncoder().encode(collected.html);
    const htmlSha256 = await sha256BytesHex(htmlBytes);
    await uploadBlobIfMissing(relay, htmlSha256, htmlBytes, "text/html; charset=utf-8");

    const uniqueBySha = new Map<string, CollectedAsset>();
    for (const asset of Object.values(collected.assets)) {
      if (!uniqueBySha.has(asset.sha256)) {
        uniqueBySha.set(asset.sha256, asset);
      }
    }

    let uploadedAssets = 0;
    let skippedAssets = 0;
    for (const asset of uniqueBySha.values()) {
      const bytes = new Uint8Array(readFileSync(asset.absPath));
      const uploaded = await uploadBlobIfMissing(relay, asset.sha256, bytes, asset.contentType);
      if (uploaded) uploadedAssets++;
      else skippedAssets++;
    }

    const assetManifest: Record<string, { sha256: string; contentType: string }> = {};
    for (const [key, info] of Object.entries(collected.assets)) {
      assetManifest[key] = { sha256: info.sha256, contentType: info.contentType };
    }

    return {
      rootRelFile: pass1.shadow.rootRelFile,
      registryRootFile: resolvedDoc,
      defaultTitle: basename(resolvedDoc, extname(resolvedDoc)),
      docDir: pass1.shadow.docDir,
      serveRoot: pass1.shadow.serveRoot,
      manifest,
      files,
      htmlSha256,
      assetManifest,
      uploadedAssets,
      skippedAssets,
      totalAssets: Object.keys(assetManifest).length,
      watchedFiles: Object.keys(files),
    };
  } finally {
    cleanupPathsList(pass1.cleanupPaths);
  }
}

// --- Command 1: `prozen publish` (initial session creation) ---

export async function publishToRelay(options: PublishToRelayOptions): Promise<PublishToRelayResult> {
  const resolvedDoc = resolve(options.docPath);
  if (!existsSync(resolvedDoc)) {
    throw new Error(`Document not found: ${resolvedDoc}`);
  }

  const resolved = resolveEffectiveRelayConnection(options.relay, options.configDir);
  const relayUrl = resolved.relayUrl;
  if (!relayUrl) {
    throw new Error(
      "Missing relay URL. Pass --relay <url>, set PROZEN_RELAY_URL, or run 'prozen relay config'.",
    );
  }
  if (!resolved.hostToken) {
    throw new Error(
      "Missing host relay token. Pass --token <secret>, set PROZEN_RELAY_TOKEN, or run 'prozen relay config'.",
    );
  }
  const relay: RelayConnectionConfig = {
    relayUrl,
    hostToken: resolved.hostToken,
    headers: resolved.headers,
  };

  const allDocMatches = findPublishedSessionsForTarget(resolvedDoc, options.configDir);
  let sessionId = options.sessionId?.trim();

  if (sessionId) {
    const existingById = findPublishedSession(sessionId, options.configDir);
    if (existingById) {
      throw new Error(
        `Session "${sessionId}" already exists.\n` +
          `To refresh it with local changes, run: prozen update ${sessionId}\n` +
          `To create a new sharing session, choose a different --session ID or omit --session with --new.`,
      );
    }
  } else if (options.createNew) {
    const existingIds = new Set(Object.keys(readPublishedRegistry(options.configDir).sessions));
    do {
      sessionId = makeSessionSlug(resolvedDoc);
    } while (existingIds.has(sessionId));
  } else {
    const activeMatches = allDocMatches.filter((m) => !m.revoked);
    if (activeMatches.length === 1) {
      const active = activeMatches[0]!;
      throw new Error(
        `Document "${options.docPath}" already has an active published session (${active.sessionId}).\n` +
          `To refresh it with local changes, run:\n` +
          `  prozen update ${options.docPath}\n` +
          `To create a separate new sharing session, re-run with --new:\n` +
          `  prozen publish ${options.docPath} --new`,
      );
    }
    if (activeMatches.length > 1) {
      const list = activeMatches.map((m) => `  • ${m.sessionId} (${m.relayUrl})`).join("\n");
      throw new Error(
        `Document "${options.docPath}" already has ${activeMatches.length} active published sessions:\n` +
          `${list}\n` +
          `To refresh an existing session, run 'prozen ls' and then 'prozen update <sessionId>'.\n` +
          `To create another isolated sharing session, re-run with --new:\n` +
          `  prozen publish ${options.docPath} --new`,
      );
    }
    const existingIds = new Set(Object.keys(readPublishedRegistry(options.configDir).sessions));
    do {
      sessionId = makeSessionSlug(resolvedDoc);
    } while (existingIds.has(sessionId));
    if (allDocMatches.length > 0) {
      options.onLog?.(
        `Creating new session "${sessionId}" (note: ${allDocMatches.length} revoked session(s) also exist for this file; run 'prozen ls' or 'prozen restore <id>' to manage them).`,
      );
    }
  }

  const bundle = await prepareAndUploadPass1Bundle(resolvedDoc, relay, options, "publish");

  let editToken = options.access?.editToken;
  let commentToken = options.access?.commentToken;
  let viewToken = options.access?.viewToken;

  if (options.generateTokens) {
    editToken = editToken || `ed_${generateRandomHex(16)}`;
    commentToken = commentToken || `cm_${generateRandomHex(16)}`;
    viewToken = viewToken || `vw_${generateRandomHex(16)}`;
  }

  const accessPolicy: Record<string, unknown> = {
    hostEmail: options.access?.hostEmail ?? resolved.hostEmail,
    editors: options.access?.editors ?? [],
    commenters: options.access?.commenters ?? [],
    viewers: options.access?.viewers ?? [],
    editToken,
    commentToken,
    viewToken,
    requireToken: options.access?.requireToken ?? false,
    expiresAt: options.access?.expiresAt ?? null,
    ...(options.access?.commenterBranches !== undefined
      ? { commenterBranches: options.access.commenterBranches }
      : {}),
    ...(options.access?.commenterHistory !== undefined
      ? { commenterHistory: options.access.commenterHistory }
      : {}),
    ...(options.access?.commenterCommentLevel !== undefined
      ? { commenterCommentLevel: options.access.commenterCommentLevel }
      : {}),
    ...(options.access?.viewerBranches !== undefined
      ? { viewerBranches: options.access.viewerBranches }
      : {}),
    ...(options.access?.viewerHistory !== undefined
      ? { viewerHistory: options.access.viewerHistory }
      : {}),
    ...(options.access?.collaboratorPermissions &&
    Object.keys(options.access.collaboratorPermissions).length > 0
      ? { collaboratorPermissions: options.access.collaboratorPermissions }
      : {}),
  };

  const title = options.title ?? bundle.defaultTitle;
  const pubRes = await fetch(
    `${relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}/publish`,
    {
      method: "POST",
      headers: buildAdminHeaders(relay, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        mode: "create",
        sessionId,
        rootFile: bundle.rootRelFile,
        title,
        htmlSha256: bundle.htmlSha256,
        pages: bundle.pages,
        defaultRoute: bundle.defaultRoute,
        assets: bundle.assetManifest,
        manifest: bundle.manifest,
        files: bundle.files,
        accessPolicy,
        message: options.message,
      }),
    },
  );

  if (!pubRes.ok) {
    const errText = await pubRes.text().catch(() => "");
    throw new Error(`Relay publish failed (${pubRes.status}): ${errText}`);
  }

  const pubJson = (await pubRes.json()) as {
    ok: boolean;
    mode: "created" | "updated";
    pass1VersionId: string;
    revision: RelayRevisionSummary;
  };

  const nowIso = new Date().toISOString();
  savePublishedSession(
    {
      sessionId,
      relayUrl,
      rootFile: bundle.registryRootFile,
      docDir: bundle.docDir,
      serveRoot: bundle.serveRoot,
      title,
      createdAt: nowIso,
      updatedAt: nowIso,
      revoked: false,
      editToken,
      commentToken,
      viewToken,
    },
    options.configDir,
  );

  const shareUrl = `${relayUrl}/s/${encodeURIComponent(sessionId)}`;
  return {
    sessionId,
    mode: pubJson.mode,
    relayUrl,
    shareUrl,
    editUrl: editToken ? `${shareUrl}?token=${encodeURIComponent(editToken)}` : undefined,
    commentUrl: commentToken ? `${shareUrl}?token=${encodeURIComponent(commentToken)}` : undefined,
    viewUrl: viewToken ? `${shareUrl}?token=${encodeURIComponent(viewToken)}` : undefined,
    pass1VersionId: pubJson.pass1VersionId,
    revision: pubJson.revision,
    uploadedAssets: bundle.uploadedAssets,
    skippedAssets: bundle.skippedAssets,
    totalAssets: bundle.totalAssets,
    watchedFiles: bundle.watchedFiles,
  };
}

// --- Command 2: `prozen update` (refresh Pass-1 HTML/computations on an existing session) ---

export async function updateRelaySession(
  options: UpdateRelaySessionOptions,
): Promise<UpdateRelaySessionResult> {
  let sessionId = options.sessionId?.trim();
  let existingRecord: PublishedSessionRecord | null = null;

  if (sessionId) {
    existingRecord = findPublishedSession(sessionId, options.configDir);
  } else {
    const matches = findPublishedSessionsForTarget(options.target, options.configDir);
    if (matches.length === 0) {
      throw new Error(
        `No published session found for "${options.target}". Publish it first with 'prozen publish ${options.target}' or specify --session <id>.`,
      );
    }
    if (matches.length > 1) {
      throw formatAmbiguousSessionsError(options.target, matches, "prozen update <id>");
    }
    existingRecord = matches[0]!;
    sessionId = existingRecord.sessionId;
  }

  let resolvedDoc: string | null = null;
  if (options.docPath) {
    resolvedDoc = resolve(options.docPath);
  } else {
    const candidateTarget = resolve(options.target);
    if (existsSync(candidateTarget)) {
      resolvedDoc = candidateTarget;
    } else if (existingRecord?.rootFile) {
      resolvedDoc = resolve(existingRecord.rootFile);
    }
  }

  if (!resolvedDoc || !existsSync(resolvedDoc)) {
    throw new Error(
      `Document not found for session "${sessionId}": ${resolvedDoc ?? "(unknown path)"}. Pass the local .qmd file path along with --session ${sessionId}.`,
    );
  }

  const resolved = resolveEffectiveRelayConnection(
    {
      relayUrl: options.relay?.relayUrl || existingRecord?.relayUrl,
      hostToken: options.relay?.hostToken,
      headers: options.relay?.headers,
      cfAccessClientId: options.relay?.cfAccessClientId,
      cfAccessClientSecret: options.relay?.cfAccessClientSecret,
    },
    options.configDir,
  );
  const relayUrl = resolved.relayUrl;
  if (!relayUrl) {
    throw new Error(
      `Missing relay URL for "${options.target}". Pass --relay <url>, set PROZEN_RELAY_URL, or run 'prozen relay config'.`,
    );
  }
  if (!resolved.hostToken) {
    throw new Error(
      "Missing host relay token. Pass --token <secret>, set PROZEN_RELAY_TOKEN, or run 'prozen relay config'.",
    );
  }
  const relay: RelayConnectionConfig = {
    relayUrl,
    hostToken: resolved.hostToken,
    headers: resolved.headers,
  };

  const bundle = await prepareAndUploadPass1Bundle(resolvedDoc, relay, options, "update");

  const title = options.title ?? existingRecord?.title ?? bundle.defaultTitle;
  const pubRes = await fetch(
    `${relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}/publish`,
    {
      method: "POST",
      headers: buildAdminHeaders(relay, { "Content-Type": "application/json" }),
      body: JSON.stringify({
        mode: "update",
        sessionId,
        rootFile: bundle.rootRelFile,
        title: options.title,
        htmlSha256: bundle.htmlSha256,
        pages: bundle.pages,
        defaultRoute: bundle.defaultRoute,
        assets: bundle.assetManifest,
        manifest: bundle.manifest,
        files: bundle.files,
        message: options.message,
        branchId: options.branchId,
        updateAllBranches: options.updateAllBranches ?? true,
        overwriteProse: options.overwriteProse,
        overwriteAllBranches: options.overwriteAllBranches,
      }),
    },
  );

  if (!pubRes.ok) {
    const errText = await pubRes.text().catch(() => "");
    throw new Error(`Relay update failed (${pubRes.status}): ${errText}`);
  }

  const pubJson = (await pubRes.json()) as {
    ok: boolean;
    mode: "created" | "updated";
    pass1VersionId: string;
    revision: RelayRevisionSummary;
    updatedBranches?: string[];
    overwrittenBranches?: string[];
    removedFiles?: Array<{ branchId: string; files: string[] }>;
    conflicts?: Array<{ branchId: string; file: string; conflictCount: number }>;
    staleFilesByBranch?: Record<string, string[]>;
  };

  const nowIso = new Date().toISOString();
  savePublishedSession(
    {
      sessionId,
      relayUrl,
      rootFile: bundle.registryRootFile,
      docDir: bundle.docDir,
      serveRoot: bundle.serveRoot,
      title,
      createdAt: existingRecord?.createdAt ?? nowIso,
      updatedAt: nowIso,
      revoked: existingRecord?.revoked ?? false,
      revokedAt: existingRecord?.revokedAt,
      editToken: existingRecord?.editToken,
      commentToken: existingRecord?.commentToken,
      viewToken: existingRecord?.viewToken,
      lastPulledRevByBranch: existingRecord?.lastPulledRevByBranch,
      pulledRevCommits: existingRecord?.pulledRevCommits,
    },
    options.configDir,
  );

  const shareUrl = `${relayUrl}/s/${encodeURIComponent(sessionId)}`;
  return {
    sessionId,
    mode: pubJson.mode,
    relayUrl,
    shareUrl,
    editUrl: existingRecord?.editToken
      ? `${shareUrl}?token=${encodeURIComponent(existingRecord.editToken)}`
      : undefined,
    commentUrl: existingRecord?.commentToken
      ? `${shareUrl}?token=${encodeURIComponent(existingRecord.commentToken)}`
      : undefined,
    viewUrl: existingRecord?.viewToken
      ? `${shareUrl}?token=${encodeURIComponent(existingRecord.viewToken)}`
      : undefined,
    pass1VersionId: pubJson.pass1VersionId,
    revision: pubJson.revision,
    updatedBranches: pubJson.updatedBranches,
    overwrittenBranches: pubJson.overwrittenBranches,
    removedFiles: pubJson.removedFiles,
    conflicts: pubJson.conflicts,
    staleFilesByBranch: pubJson.staleFilesByBranch,
    uploadedAssets: bundle.uploadedAssets,
    skippedAssets: bundle.skippedAssets,
    totalAssets: bundle.totalAssets,
    watchedFiles: bundle.watchedFiles,
  };
}

// --- Command 2: `prozen pull` ---

function validateAndMergePulledExport(
  exported: PullExportResponse,
  docDir: string,
  serveRoot: string,
  localSnapshot: Map<string, string>,
  allowUnsafe?: boolean,
): {
  files: PulledFileSummary[];
  pendingWrites: Array<{ absPath: string; relFile: string; content: string }>;
} {
  // --- Defense-in-depth LOCAL security validation BEFORE touching disk ---
  if (!allowUnsafe) {
    for (const relFile of Object.keys(exported.currentFiles)) {
      if (!(relFile in exported.baseFiles)) {
        throw new Error(
          `Security check failed (${exported.branchId}): remote relay returned an unknown file "${relFile}" not present in the original publish. Refusing to write to disk (pass --allow-unsafe to inspect/override).`,
        );
      }
      const absTarget = resolve(docDir, relFile);
      if (!isWithinDir(absTarget, serveRoot)) {
        throw new Error(
          `Security check failed (${exported.branchId}): file path "${relFile}" resolves outside repository boundary (${serveRoot}).`,
        );
      }
      if (!relFile.startsWith("..") && !isSafeWatchedFilePath(relFile, Object.keys(exported.baseFiles))) {
        throw new Error(`Security check failed (${exported.branchId}): unsafe watched file path "${relFile}".`);
      }
    }

    const proseCheck = validateProseOnlyFiles(exported.baseFiles, exported.currentFiles, {
      allowBareR: Boolean(exported.knitrInlineR),
    });
    if (!proseCheck.ok) {
      throw new Error(
        `Security check failed (${exported.branchId}) on "${proseCheck.file ?? "unknown"}": ${proseCheck.reason}. ` +
          `No local files were modified. (Inspect remote revisions or pass --allow-unsafe to override.)`,
      );
    }
  }

  const files: PulledFileSummary[] = [];
  const pendingWrites: Array<{ absPath: string; relFile: string; content: string }> = [];

  for (const [relFile, remoteRaw] of Object.entries(exported.currentFiles).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const absPath = resolve(docDir, relFile);
    const baseText = normalizeLineEndings(exported.baseFiles[relFile] ?? "");
    const remoteText = normalizeLineEndings(remoteRaw);
    const localText = localSnapshot.has(relFile)
      ? localSnapshot.get(relFile)!
      : existsSync(absPath)
        ? normalizeLineEndings(readFileSync(absPath, "utf8"))
        : baseText;

    const merged = threeWayMergeText(baseText, localText, remoteText);
    const changed = merged.merged !== localText;
    const stats = computeFileDiffStats(localText, merged.merged);
    const diff = changed ? computeUnifiedDiff(localText, merged.merged, relFile) : "";

    files.push({
      file: relFile,
      absPath,
      changed,
      hasConflicts: merged.hasConflicts,
      conflictCount: merged.conflictCount,
      stats,
      diff,
    });

    if (changed) {
      pendingWrites.push({ absPath, relFile, content: merged.merged });
    }
  }

  return { files, pendingWrites };
}

export function sanitizeVcsBranchName(branchId: string, prefix = "prozen/"): string {
  const cleanedBranch = branchId
    .trim()
    .replace(/[\s~^:?*\[\\@{}\x00-\x1f\x7f]+/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^[/. -]+|[/. -]+$/g, "")
    .replace(/-+/g, "-") || "branch";

  const cleanedPrefix = prefix
    .trim()
    .replace(/[\s~^:?*\[\\@{}\x00-\x1f\x7f]+/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/^\/+/, "");

  if (!cleanedPrefix) return cleanedBranch;
  const sep = cleanedPrefix.endsWith("/") || cleanedPrefix.endsWith("-") ? "" : "/";
  return `${cleanedPrefix}${sep}${cleanedBranch}`;
}

function runSyncOrThrow(
  cmd: string[],
  cwd: string,
  label: string,
  extraEnv?: Record<string, string>,
): string {
  const proc = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
  const stdout = new TextDecoder().decode(proc.stdout);
  const stderr = new TextDecoder().decode(proc.stderr);
  if (proc.exitCode !== 0) {
    throw new Error(`${label} failed (${cmd.join(" ")}): ${stderr.trim() || stdout.trim() || `exit ${proc.exitCode}`}`);
  }
  return stdout.trim();
}

export function detectVcs(cwd: string): "jj" | "git" | "none" {
  try {
    if (Bun.spawnSync(["jj", "--no-pager", "root"], { cwd, stdout: "pipe", stderr: "pipe" }).exitCode === 0) {
      return "jj";
    }
  } catch {
    // jj not installed
  }
  try {
    if (Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stdout: "pipe", stderr: "pipe" }).exitCode === 0) {
      return "git";
    }
  } catch {
    // git not installed
  }
  return "none";
}

function detectPullVcs(
  cwd: string,
  explicit?: "jj" | "git",
  allowNone?: boolean,
): "jj" | "git" | "none" {
  const checkJj = () => {
    try {
      return Bun.spawnSync(["jj", "--no-pager", "root"], { cwd, stdout: "pipe", stderr: "pipe" }).exitCode === 0;
    } catch {
      return false;
    }
  };
  const checkGit = () => {
    try {
      return Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stdout: "pipe", stderr: "pipe" }).exitCode === 0;
    } catch {
      return false;
    }
  };

  if (explicit === "jj") {
    if (!checkJj()) {
      throw new Error(`--jj requested, but "${cwd}" is not inside a jj repository.`);
    }
    return "jj";
  }
  if (explicit === "git") {
    if (!checkGit()) {
      throw new Error(`--git requested, but "${cwd}" is not inside a git repository.`);
    }
    return "git";
  }
  if (checkJj()) return "jj";
  if (checkGit()) return "git";
  if (allowNone) return "none";
  throw new Error(
    `Cannot pull multiple branches: "${cwd}" is not inside a jj or git repository. ` +
      `Initialize jj/git, pass --dry-run to preview diffs, or pull a single branch with --branch <name>.`,
  );
}

function normalizeFilesMap(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(files)) {
    out[k] = normalizeLineEndings(v);
  }
  return out;
}

function reconstructRevisionFiles(
  entry: PullExportRevisionEntry,
  blobs: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [relFile, digest] of Object.entries(entry.fileHashes)) {
    out[relFile] = normalizeLineEndings(blobs[digest] ?? "");
  }
  return out;
}

function filesMapsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!(k in b) || normalizeLineEndings(a[k] ?? "") !== normalizeLineEndings(b[k] ?? "")) {
      return false;
    }
  }
  return true;
}

function parseAuthorIdentity(rawAuthor?: string): { name: string; email: string } | null {
  if (!rawAuthor || !rawAuthor.trim()) return null;
  const trimmed = rawAuthor.trim();
  const angle = trimmed.match(/^(.+?)\s*<([^>]+)>$/);
  if (angle) {
    const name = angle[1]!.trim();
    const email = angle[2]!.trim();
    if (name && email) return { name, email };
  }
  if (trimmed.includes("@")) {
    const local = trimmed.split("@")[0]?.trim() || trimmed;
    return { name: local, email: trimmed };
  }
  const slug =
    trimmed
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "collaborator";
  return { name: trimmed, email: `${slug}@prozen.local` };
}

export function formatReplayCommitMessage(
  step: ReplayStep,
  sessionId: string,
  isSquash: boolean,
): string {
  if (isSquash) {
    return step.message;
  }
  const subject =
    (step.message || `Prozen checkpoint (${step.revisionId})`).split(/\r?\n/)[0]?.trim() ||
    `Prozen checkpoint (${step.revisionId})`;
  const trailers = [
    `Prozen-Session: ${sessionId}`,
    `Prozen-Branch: ${step.branchId}`,
    `Prozen-Revision: ${step.revisionId}`,
  ];
  if (step.authors.length > 0) {
    trailers.push(`Prozen-Authors: ${step.authors.join(", ")}`);
  }
  return `${subject}\n\n${trailers.join("\n")}`;
}

/**
 * Plan the ordered sequence of local commits/revisions to replay from a `PullExportResponse`.
 *
 * - `"replay"` (default): Replays every `named` checkpoint and `rollback` 1:1, folding preceding
 *   `auto` checkpoints into the next named checkpoint (and emitting one trailing commit if
 *   uncheckpointed/auto edits exist after the last named checkpoint). Zero-diff `branch` and
 *   `publish` markers are aliased to their parent so fork points are preserved with zero empty commits.
 * - `"all-revisions"`: Replays every revision with file changes, including individual `auto` checkpoints.
 * - `"squash"`: Collapses the entire branch diff into a single commit (legacy behavior).
 */
export function planReplaySteps(
  exported: PullExportResponse,
  options: { mode: PullReplayMode; sinceRevId?: string },
): ReplayPlan {
  const { mode, sinceRevId } = options;
  const baseFiles = normalizeFilesMap(exported.baseFiles);
  const currentFiles = normalizeFilesMap(exported.currentFiles);

  if (
    mode === "squash" ||
    !exported.revisionChain ||
    exported.revisionChain.length === 0 ||
    !exported.blobs
  ) {
    const anchorRevId = exported.revisionChain?.[0]?.id ?? null;
    if (filesMapsEqual(baseFiles, currentFiles)) {
      return { anchorRevId, anchorAliases: anchorRevId ? [anchorRevId] : [], steps: [] };
    }
    const authorsLabel =
      exported.authors.length > 0 ? ` by ${exported.authors.join(", ")}` : "";
    const commitMsg = `Prozen pull: ${exported.sessionId} (${exported.branchId}@${exported.revisionId})${authorsLabel}`;
    const coveredRevIds = exported.revisionChain
      ? exported.revisionChain.slice(1).map((r) => r.id)
      : [exported.revisionId];
    if (!coveredRevIds.includes(exported.revisionId)) {
      coveredRevIds.push(exported.revisionId);
    }
    const tipMeta = exported.revisions[exported.revisions.length - 1];
    return {
      anchorRevId,
      anchorAliases: anchorRevId ? [anchorRevId] : [],
      steps: [
        {
          revisionId: exported.revisionId,
          coveredRevIds,
          parentRevId: anchorRevId,
          branchId: exported.branchId,
          kind: tipMeta?.kind ?? "named",
          message: commitMsg,
          authors: exported.authors,
          createdAt: tipMeta?.createdAt ?? new Date().toISOString(),
          prevFiles: baseFiles,
          nextFiles: currentFiles,
        },
      ],
    };
  }

  const chain = exported.revisionChain;
  const blobs = exported.blobs;

  let startIdx = 0;
  if (sinceRevId) {
    const foundIdx = chain.findIndex((r) => r.id === sinceRevId);
    if (foundIdx >= 0) {
      startIdx = foundIdx;
    }
  }

  const anchorEntry = chain[startIdx]!;
  const anchorRevId = anchorEntry.id;
  const anchorAliases: string[] = [anchorRevId];
  let lastEmittedRevId = anchorRevId;
  let lastEmittedFiles = reconstructRevisionFiles(anchorEntry, blobs);

  const steps: ReplayStep[] = [];
  let pendingAutoAuthors: string[] = [];
  let pendingAutoRevIds: string[] = [];
  let lastPendingAuto: PullExportRevisionEntry | null = null;

  const aliasToLastEmitted = (revId: string) => {
    if (steps.length > 0) {
      steps[steps.length - 1]!.coveredRevIds.push(revId);
    } else {
      anchorAliases.push(revId);
    }
  };

  for (let i = startIdx + 1; i < chain.length; i++) {
    const entry = chain[i]!;
    const entryFiles = reconstructRevisionFiles(entry, blobs);

    if (entry.kind === "branch") {
      aliasToLastEmitted(entry.id);
      continue;
    }

    if (entry.kind === "publish") {
      if (filesMapsEqual(lastEmittedFiles, entryFiles)) {
        aliasToLastEmitted(entry.id);
        continue;
      }
      if (mode === "all-revisions") {
        steps.push({
          revisionId: entry.id,
          coveredRevIds: [entry.id],
          parentRevId: lastEmittedRevId,
          branchId: entry.branchId,
          kind: entry.kind,
          message: entry.message,
          authors: [...entry.authors],
          createdAt: entry.createdAt,
          prevFiles: lastEmittedFiles,
          nextFiles: entryFiles,
        });
        lastEmittedRevId = entry.id;
        lastEmittedFiles = entryFiles;
      } else {
        // Flush any accumulated auto edits before a publish sync point that modified files
        if (lastPendingAuto) {
          const autoFiles = reconstructRevisionFiles(lastPendingAuto, blobs);
          if (!filesMapsEqual(lastEmittedFiles, autoFiles)) {
            steps.push({
              revisionId: lastPendingAuto.id,
              coveredRevIds: [...pendingAutoRevIds],
              parentRevId: lastEmittedRevId,
              branchId: lastPendingAuto.branchId,
              kind: "auto",
              message: lastPendingAuto.message,
              authors: Array.from(new Set(pendingAutoAuthors)),
              createdAt: lastPendingAuto.createdAt,
              prevFiles: lastEmittedFiles,
              nextFiles: autoFiles,
            });
            lastEmittedRevId = lastPendingAuto.id;
            lastEmittedFiles = autoFiles;
          } else {
            for (const id of pendingAutoRevIds) aliasToLastEmitted(id);
          }
          pendingAutoAuthors = [];
          pendingAutoRevIds = [];
          lastPendingAuto = null;
        }
        // Advance tracking base across the publish sync point
        aliasToLastEmitted(entry.id);
        lastEmittedFiles = entryFiles;
      }
      continue;
    }

    if (entry.kind === "auto") {
      if (mode === "all-revisions") {
        if (!filesMapsEqual(lastEmittedFiles, entryFiles)) {
          steps.push({
            revisionId: entry.id,
            coveredRevIds: [entry.id],
            parentRevId: lastEmittedRevId,
            branchId: entry.branchId,
            kind: "auto",
            message: entry.message,
            authors: [...entry.authors],
            createdAt: entry.createdAt,
            prevFiles: lastEmittedFiles,
            nextFiles: entryFiles,
          });
          lastEmittedRevId = entry.id;
          lastEmittedFiles = entryFiles;
        } else {
          aliasToLastEmitted(entry.id);
        }
      } else {
        pendingAutoAuthors.push(...entry.authors);
        pendingAutoRevIds.push(entry.id);
        lastPendingAuto = entry;
      }
      continue;
    }

    // `named` or `rollback`
    const combinedAuthors = Array.from(new Set([...pendingAutoAuthors, ...entry.authors]));
    const combinedCovered = [...pendingAutoRevIds, entry.id];
    pendingAutoAuthors = [];
    pendingAutoRevIds = [];
    lastPendingAuto = null;

    if (!filesMapsEqual(lastEmittedFiles, entryFiles)) {
      steps.push({
        revisionId: entry.id,
        coveredRevIds: combinedCovered,
        parentRevId: lastEmittedRevId,
        branchId: entry.branchId,
        kind: entry.kind,
        message: entry.message,
        authors: combinedAuthors,
        createdAt: entry.createdAt,
        prevFiles: lastEmittedFiles,
        nextFiles: entryFiles,
      });
      lastEmittedRevId = entry.id;
      lastEmittedFiles = entryFiles;
    } else {
      for (const id of combinedCovered) aliasToLastEmitted(id);
    }
  }

  // Emit one trailing commit if uncheckpointed/auto edits exist after the last named checkpoint
  if (lastPendingAuto) {
    const trailingFiles = reconstructRevisionFiles(lastPendingAuto, blobs);
    if (!filesMapsEqual(lastEmittedFiles, trailingFiles)) {
      steps.push({
        revisionId: lastPendingAuto.id,
        coveredRevIds: [...pendingAutoRevIds],
        parentRevId: lastEmittedRevId,
        branchId: lastPendingAuto.branchId,
        kind: "auto",
        message: lastPendingAuto.message,
        authors: Array.from(new Set(pendingAutoAuthors)),
        createdAt: lastPendingAuto.createdAt,
        prevFiles: lastEmittedFiles,
        nextFiles: trailingFiles,
      });
    } else {
      for (const id of pendingAutoRevIds) aliasToLastEmitted(id);
    }
  }

  return { anchorRevId, anchorAliases, steps };
}

function validateReplayStepsSecurity(
  exported: PullExportResponse,
  steps: ReplayStep[],
  docDir: string,
  serveRoot: string,
  allowUnsafe?: boolean,
): void {
  if (allowUnsafe) return;
  const currentBaseKeys = Object.keys(exported.baseFiles);
  for (const step of steps) {
    const stepAllowedKeys = Array.from(new Set([...currentBaseKeys, ...Object.keys(step.prevFiles)]));
    for (const relFile of Object.keys(step.nextFiles)) {
      if (!(relFile in step.prevFiles) && !(relFile in exported.baseFiles)) {
        throw new Error(
          `Security check failed (${exported.branchId}@${step.revisionId}): unknown file "${relFile}" not present in published base.`,
        );
      }
      const absTarget = resolve(docDir, relFile);
      if (!isWithinDir(absTarget, serveRoot)) {
        throw new Error(
          `Security check failed (${exported.branchId}@${step.revisionId}): file path "${relFile}" resolves outside repository boundary (${serveRoot}).`,
        );
      }
      if (!relFile.startsWith("..") && !isSafeWatchedFilePath(relFile, stepAllowedKeys)) {
        throw new Error(
          `Security check failed (${exported.branchId}@${step.revisionId}): unsafe watched file path "${relFile}".`,
        );
      }
    }
    const proseCheck = validateProseOnlyFiles(step.prevFiles, step.nextFiles, {
      allowBareR: Boolean(exported.knitrInlineR),
    });
    if (!proseCheck.ok) {
      throw new Error(
        `Security check failed (${exported.branchId}@${step.revisionId}) on "${proseCheck.file ?? "unknown"}": ${proseCheck.reason}. ` +
          `No local files were modified. (Inspect remote revisions or pass --allow-unsafe to override.)`,
      );
    }
  }
}

function mergeStepOntoLocal(
  step: ReplayStep,
  currentLocal: Map<string, string>,
  docDir: string,
): {
  nextLocal: Map<string, string>;
  pendingWrites: Array<{ absPath: string; relFile: string; content: string }>;
  conflictedFiles: string[];
} {
  const nextLocal = new Map(currentLocal);
  const pendingWrites: Array<{ absPath: string; relFile: string; content: string }> = [];
  const conflictedFiles: string[] = [];

  for (const [relFile, nextRaw] of Object.entries(step.nextFiles).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const prevRemote = normalizeLineEndings(step.prevFiles[relFile] ?? "");
    const nextRemote = normalizeLineEndings(nextRaw);
    if (prevRemote === nextRemote) continue;

    const absPath = resolve(docDir, relFile);
    const localText = nextLocal.has(relFile)
      ? nextLocal.get(relFile)!
      : existsSync(absPath)
        ? normalizeLineEndings(readFileSync(absPath, "utf8"))
        : prevRemote;

    const merged = threeWayMergeText(prevRemote, localText, nextRemote);
    nextLocal.set(relFile, merged.merged);
    if (merged.hasConflicts) {
      conflictedFiles.push(relFile);
    }
    if (merged.merged !== localText) {
      pendingWrites.push({ absPath, relFile, content: merged.merged });
    }
  }

  return { nextLocal, pendingWrites, conflictedFiles };
}

function getGitIdentityFlags(docDir: string): string[] {
  const hasUserName =
    Bun.spawnSync(["git", "config", "user.name"], { cwd: docDir, stdout: "pipe", stderr: "pipe" })
      .exitCode === 0;
  const hasUserEmail =
    Bun.spawnSync(["git", "config", "user.email"], { cwd: docDir, stdout: "pipe", stderr: "pipe" })
      .exitCode === 0;
  return hasUserName && hasUserEmail
    ? []
    : ["-c", "user.name=Prozen", "-c", "user.email=prozen@local"];
}

function isCommitAncestorOfHead(vcs: "jj" | "git", commitId: string, cwd: string): boolean {
  if (!commitId) return false;
  try {
    if (vcs === "git") {
      return (
        Bun.spawnSync(["git", "merge-base", "--is-ancestor", commitId, "HEAD"], {
          cwd,
          stdout: "pipe",
          stderr: "pipe",
        }).exitCode === 0
      );
    }
    const proc = Bun.spawnSync(
      ["jj", "--no-pager", "log", "-r", `${commitId} & ancestors(@)`, "--no-graph", "-T", "commit_id"],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    return proc.exitCode === 0 && new TextDecoder().decode(proc.stdout).trim().length > 0;
  } catch {
    return false;
  }
}

function commitAuthorEnvForGit(step: ReplayStep): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  const author = parseAuthorIdentity(step.authors[0]);
  if (author) {
    env.GIT_AUTHOR_NAME = author.name;
    env.GIT_AUTHOR_EMAIL = author.email;
  }
  if (step.createdAt && Number.isFinite(Date.parse(step.createdAt))) {
    env.GIT_AUTHOR_DATE = step.createdAt;
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function commitAuthorEnvForJj(step: ReplayStep): Record<string, string> | undefined {
  const author = parseAuthorIdentity(step.authors[0]);
  if (!author) return undefined;
  return {
    JJ_USER: author.name,
    JJ_EMAIL: author.email,
  };
}

export async function pullFromRelay(options: PullFromRelayOptions): Promise<PullFromRelayResult> {
  if (options.createJjChange && options.createGitCommit) {
    throw new Error("Cannot pass both --jj and --git.");
  }

  const { sessionId, relay, record } = resolveRelayConfigForTarget(
    options.target,
    "pull",
    options.relay,
    options.configDir,
  );

  const docDir =
    record?.docDir ??
    (existsSync(options.target)
      ? statSync(resolve(options.target)).isDirectory()
        ? resolve(options.target)
        : dirname(resolve(options.target))
      : process.cwd());
  const serveRoot = record?.serveRoot ?? docDir;

  const targetBranch = options.branchId ?? "main";
  const replayMode: PullReplayMode = options.squash
    ? "squash"
    : options.allRevisions
      ? "all-revisions"
      : "replay";
  const targetVcs: "jj" | "git" | null = options.createJjChange
    ? "jj"
    : options.createGitCommit
      ? "git"
      : null;

  // Incremental watermark: only skip already-pulled checkpoints if their local commit is an ancestor of HEAD/@
  let sinceRevId: string | undefined;
  if (targetVcs && !options.revId && !options.squash && record?.lastPulledRevByBranch?.[targetBranch]) {
    const candidateRev = record.lastPulledRevByBranch[targetBranch]!;
    const candidateCommit = record.pulledRevCommits?.[candidateRev];
    if (candidateCommit && isCommitAncestorOfHead(targetVcs, candidateCommit, docDir)) {
      sinceRevId = candidateRev;
    }
  }

  const query = new URLSearchParams();
  if (options.branchId) query.set("branch", options.branchId);
  if (options.revId) query.set("rev", options.revId);
  if (sinceRevId) query.set("sinceRev", sinceRevId);
  const qs = query.toString() ? `?${query.toString()}` : "";

  const res = await fetch(
    `${relay.relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}/pull${qs}`,
    {
      method: "GET",
      headers: buildAdminHeaders(relay),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Relay pull failed (${res.status}): ${errText}`);
  }

  const exported = (await res.json()) as PullExportResponse;
  const { files, pendingWrites } = validateAndMergePulledExport(
    exported,
    docDir,
    serveRoot,
    new Map(),
    options.allowUnsafe,
  );

  const plan = planReplaySteps(exported, { mode: replayMode, sinceRevId });
  validateReplayStepsSecurity(exported, plan.steps, docDir, serveRoot, options.allowUnsafe);

  let jjChangeCreated = false;
  let gitCommitCreated = false;
  let wroteFiles = false;
  let replayedCommits = 0;
  let conflictedRevisionId: string | undefined;
  let conflictedFiles = files.filter((f) => f.hasConflicts).map((f) => f.file);

  if (!options.dryRun) {
    if (!targetVcs) {
      // Plain working-tree pull (no VCS commits)
      if (pendingWrites.length > 0) {
        for (const w of pendingWrites) {
          mkdirSync(dirname(w.absPath), { recursive: true });
          writeFileSync(w.absPath, w.content, "utf8");
        }
        wroteFiles = true;
      }
    } else {
      // VCS replay (`--jj` or `--git`)
      detectPullVcs(docDir, targetVcs);
      if (targetVcs === "git") {
        const staged = runSyncOrThrow(
          ["git", "diff", "--cached", "--name-only"],
          docDir,
          "Checking git staged changes",
        );
        if (staged.length > 0) {
          throw new Error(
            "Git index already has staged changes. Commit or unstage them before running " +
              "'prozen pull --git' (or run with --dry-run to preview diffs).",
          );
        }
      }

      const stepsToReplay = plan.steps;
      const isSquash = replayMode === "squash";
      const gitIdentityFlags = targetVcs === "git" ? getGitIdentityFlags(docDir) : [];

      const currentLocal = new Map<string, string>();
      for (const relFile of Object.keys(exported.currentFiles)) {
        const absPath = resolve(docDir, relFile);
        if (existsSync(absPath)) {
          currentLocal.set(relFile, normalizeLineEndings(readFileSync(absPath, "utf8")));
        }
      }

      const newRevCommits: Record<string, string> = {};
      const stepConflicts: string[] = [];

      for (const step of stepsToReplay) {
        const mergedStep = mergeStepOntoLocal(step, currentLocal, docDir);
        if (mergedStep.conflictedFiles.length > 0) {
          conflictedRevisionId = step.revisionId;
          stepConflicts.push(...mergedStep.conflictedFiles);
          // Write conflicted files so user can resolve markers, without committing them
          for (const w of mergedStep.pendingWrites) {
            mkdirSync(dirname(w.absPath), { recursive: true });
            writeFileSync(w.absPath, w.content, "utf8");
          }
          if (mergedStep.pendingWrites.length > 0) wroteFiles = true;
          options.onLog?.(
            `Stopped replay at revision ${step.revisionId} ("${step.message}") due to merge conflicts in: ${mergedStep.conflictedFiles.join(", ")}`,
          );
          break;
        }

        if (mergedStep.pendingWrites.length === 0) {
          for (const [k, v] of mergedStep.nextLocal) currentLocal.set(k, v);
          continue;
        }

        const commitMsg = formatReplayCommitMessage(step, exported.sessionId, isSquash);

        if (targetVcs === "jj") {
          runSyncOrThrow(
            ["jj", "--no-pager", "new", "-m", commitMsg],
            docDir,
            `Creating jj revision for ${step.revisionId}`,
            isSquash ? undefined : commitAuthorEnvForJj(step),
          );
          for (const w of mergedStep.pendingWrites) {
            mkdirSync(dirname(w.absPath), { recursive: true });
            writeFileSync(w.absPath, w.content, "utf8");
          }
          const commitId = runSyncOrThrow(
            ["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id"],
            docDir,
            "Reading replayed jj commit ID",
          );
          for (const cid of step.coveredRevIds) {
            newRevCommits[cid] = commitId;
          }
          jjChangeCreated = true;
          wroteFiles = true;
          replayedCommits++;
        } else {
          for (const w of mergedStep.pendingWrites) {
            mkdirSync(dirname(w.absPath), { recursive: true });
            writeFileSync(w.absPath, w.content, "utf8");
          }
          runSyncOrThrow(
            ["git", "add", "--", ...mergedStep.pendingWrites.map((w) => w.absPath)],
            docDir,
            `Staging files for ${step.revisionId}`,
          );
          runSyncOrThrow(
            ["git", ...gitIdentityFlags, "commit", "-m", commitMsg],
            docDir,
            `Creating git commit for ${step.revisionId}`,
            isSquash ? undefined : commitAuthorEnvForGit(step),
          );
          const commitId = runSyncOrThrow(
            ["git", "rev-parse", "HEAD"],
            docDir,
            "Reading replayed git commit ID",
          );
          for (const cid of step.coveredRevIds) {
            newRevCommits[cid] = commitId;
          }
          gitCommitCreated = true;
          wroteFiles = true;
          replayedCommits++;
        }

        for (const [k, v] of mergedStep.nextLocal) currentLocal.set(k, v);
      }

      if (stepConflicts.length > 0) {
        conflictedFiles = Array.from(new Set(stepConflicts));
      }

      // Persist incremental pull watermark when replay succeeded cleanly without conflicts
      if (record && replayedCommits > 0 && conflictedFiles.length === 0) {
        const nextPulledByBranch = {
          ...(record.lastPulledRevByBranch ?? {}),
          [exported.branchId]: exported.revisionId,
        };
        const nextRevCommits = {
          ...(record.pulledRevCommits ?? {}),
          ...newRevCommits,
        };
        if (!(exported.revisionId in nextRevCommits)) {
          const tipCommit =
            targetVcs === "jj"
              ? runSyncOrThrow(
                  ["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id"],
                  docDir,
                  "Reading jj tip commit",
                )
              : runSyncOrThrow(["git", "rev-parse", "HEAD"], docDir, "Reading git HEAD");
          nextRevCommits[exported.revisionId] = tipCommit;
        }
        savePublishedSession(
          {
            ...record,
            lastPulledRevByBranch: nextPulledByBranch,
            pulledRevCommits: nextRevCommits,
          },
          options.configDir,
        );
      }
    }
  }

  return {
    sessionId: exported.sessionId,
    branchId: exported.branchId,
    revisionId: exported.revisionId,
    rootFile: exported.rootFile,
    docDir,
    authors: exported.authors,
    revisions: exported.revisions,
    comments: exported.comments,
    files,
    changedFiles: files.filter((f) => f.changed).map((f) => f.file),
    conflictedFiles,
    wroteFiles,
    jjChangeCreated,
    gitCommitCreated,
    replayedCommits,
    ...(conflictedRevisionId ? { conflictedRevisionId } : {}),
  };
}

export async function pullAllBranchesFromRelay(
  options: PullAllBranchesOptions,
): Promise<PullAllBranchesResult> {
  const { sessionId, relay, record } = resolveRelayConfigForTarget(
    options.target,
    "pull",
    options.relay,
    options.configDir,
  );

  const docDir =
    record?.docDir ??
    (existsSync(options.target)
      ? statSync(resolve(options.target)).isDirectory()
        ? resolve(options.target)
        : dirname(resolve(options.target))
      : process.cwd());
  const serveRoot = record?.serveRoot ?? docDir;
  const vcs = detectPullVcs(docDir, options.vcs, Boolean(options.dryRun));
  const replayMode: PullReplayMode = options.squash
    ? "squash"
    : options.allRevisions
      ? "all-revisions"
      : "replay";
  const isSquash = replayMode === "squash";

  // 1. Discover all branches from the remote revision tree
  const logRes = await fetch(
    `${relay.relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}/log`,
    {
      method: "GET",
      headers: buildAdminHeaders(relay),
    },
  );
  if (!logRes.ok) {
    const errText = await logRes.text().catch(() => "");
    throw new Error(`Relay log failed (${logRes.status}): ${errText}`);
  }
  const history = (await logRes.json()) as RelayHistoryPayload;
  const orderedBranches = [...history.branches].sort((a, b) => {
    if (a.id === "main" && b.id !== "main") return -1;
    if (b.id === "main" && a.id !== "main") return 1;
    return a.createdAt.localeCompare(b.createdAt);
  });

  if (orderedBranches.length === 0) {
    throw new Error(`Session "${sessionId}" has no branches to pull.`);
  }

  // 2. Fetch exports for ALL branches first and capture clean local file snapshot
  const exportsList: PullExportResponse[] = [];
  const allRelFiles = new Set<string>();
  for (const br of orderedBranches) {
    const qs = `?branch=${encodeURIComponent(br.id)}`;
    const res = await fetch(
      `${relay.relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}/pull${qs}`,
      {
        method: "GET",
        headers: buildAdminHeaders(relay),
      },
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Relay pull failed for branch "${br.id}" (${res.status}): ${errText}`);
    }
    const exp = (await res.json()) as PullExportResponse;
    exportsList.push(exp);
    for (const f of Object.keys(exp.currentFiles)) allRelFiles.add(f);
  }

  const localSnapshot = new Map<string, string>();
  for (const relFile of allRelFiles) {
    const absPath = resolve(docDir, relFile);
    if (existsSync(absPath)) {
      localSnapshot.set(relFile, normalizeLineEndings(readFileSync(absPath, "utf8")));
    }
  }

  // 3. Validate & plan EVERY branch BEFORE mutating disk or VCS
  const prefix = options.branchPrefix ?? "prozen/";
  const usedVcsNames = new Set<string>();
  const prepared: Array<{
    entry: PulledBranchEntry;
    exported: PullExportResponse;
    plan: ReplayPlan;
    pendingWrites: Array<{ absPath: string; relFile: string; content: string }>;
  }> = [];

  for (const exp of exportsList) {
    const { files, pendingWrites } = validateAndMergePulledExport(
      exp,
      docDir,
      serveRoot,
      localSnapshot,
      options.allowUnsafe,
    );
    const plan = planReplaySteps(exp, { mode: replayMode });
    validateReplayStepsSecurity(exp, plan.steps, docDir, serveRoot, options.allowUnsafe);

    let vcsBranch = sanitizeVcsBranchName(exp.branchId, prefix);
    if (usedVcsNames.has(vcsBranch)) {
      let suffix = 2;
      while (usedVcsNames.has(`${vcsBranch}-${suffix}`)) suffix++;
      vcsBranch = `${vcsBranch}-${suffix}`;
    }
    usedVcsNames.add(vcsBranch);

    prepared.push({
      exported: exp,
      plan,
      pendingWrites,
      entry: {
        branchId: exp.branchId,
        vcsBranch,
        revisionId: exp.revisionId,
        authors: exp.authors,
        comments: exp.comments,
        files,
        changedFiles: files.filter((f) => f.changed).map((f) => f.file),
        conflictedFiles: files.filter((f) => f.hasConflicts).map((f) => f.file),
        replayedCommits: 0,
      },
    });
  }

  if (options.dryRun) {
    return {
      sessionId: history.sessionId,
      rootFile: history.rootFile,
      docDir,
      vcs,
      wroteVcs: false,
      branches: prepared.map((p) => p.entry),
    };
  }

  // Shared cross-branch DAG mapping: remote revision ID -> materialized local commit ID & files
  const revToLocalCommit = new Map<string, string>();
  const revToLocalFiles = new Map<string, Map<string, string>>();

  // 4. Materialize each Prozen branch with DAG-preserving replay into jj bookmarks or git branches
  if (vcs === "jj") {
    const baseCommitId = runSyncOrThrow(
      ["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id"],
      docDir,
      "Reading current jj revision",
    );

    try {
      for (const item of prepared) {
        for (const anchorId of item.plan.anchorAliases) {
          if (!revToLocalCommit.has(anchorId)) {
            revToLocalCommit.set(anchorId, baseCommitId);
            revToLocalFiles.set(anchorId, new Map(localSnapshot));
          }
        }

        let tipCommitId =
          (item.plan.anchorRevId && revToLocalCommit.get(item.plan.anchorRevId)) || baseCommitId;
        let currentLocal = new Map(
          (item.plan.anchorRevId && revToLocalFiles.get(item.plan.anchorRevId)) || localSnapshot,
        );
        let branchCommits = 0;

        for (const step of item.plan.steps) {
          const existingCommit = revToLocalCommit.get(step.revisionId);
          if (existingCommit && !isSquash) {
            tipCommitId = existingCommit;
            currentLocal = new Map(revToLocalFiles.get(step.revisionId) ?? currentLocal);
            continue;
          }

          const parentCommit =
            (!isSquash && step.parentRevId && revToLocalCommit.get(step.parentRevId)) ||
            tipCommitId;
          const parentFiles =
            (!isSquash && step.parentRevId && revToLocalFiles.get(step.parentRevId)) ||
            currentLocal;

          const mergedStep = mergeStepOntoLocal(step, parentFiles, docDir);
          if (mergedStep.conflictedFiles.length > 0) {
            item.entry.conflictedRevisionId = step.revisionId;
            item.entry.conflictedFiles = Array.from(
              new Set([...item.entry.conflictedFiles, ...mergedStep.conflictedFiles]),
            );
          }

          const commitMsg = formatReplayCommitMessage(step, item.exported.sessionId, isSquash);
          runSyncOrThrow(
            ["jj", "--no-pager", "new", parentCommit, "-m", commitMsg],
            docDir,
            `Creating jj revision for branch "${item.entry.branchId}" (${step.revisionId})`,
            isSquash ? undefined : commitAuthorEnvForJj(step),
          );
          for (const w of mergedStep.pendingWrites) {
            mkdirSync(dirname(w.absPath), { recursive: true });
            writeFileSync(w.absPath, w.content, "utf8");
          }
          const newCommitId = runSyncOrThrow(
            ["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id"],
            docDir,
            `Reading jj commit ID for "${item.entry.branchId}"`,
          );

          tipCommitId = newCommitId;
          currentLocal = mergedStep.nextLocal;
          branchCommits++;
          if (!isSquash) {
            for (const cid of step.coveredRevIds) {
              revToLocalCommit.set(cid, newCommitId);
              revToLocalFiles.set(cid, new Map(currentLocal));
            }
          }
          if (mergedStep.conflictedFiles.length > 0) {
            break;
          }
        }

        // If a branch had zero changes relative to its parent, still create/point its bookmark
        runSyncOrThrow(
          ["jj", "--no-pager", "bookmark", "set", item.entry.vcsBranch, "-r", tipCommitId],
          docDir,
          `Setting jj bookmark "${item.entry.vcsBranch}"`,
        );
        item.entry.replayedCommits = branchCommits;
        options.onLog?.(
          `Created jj bookmark "${item.entry.vcsBranch}" from Prozen branch "${item.entry.branchId}" (${branchCommits} revision(s)).`,
        );
      }
    } finally {
      runSyncOrThrow(
        ["jj", "--no-pager", "edit", baseCommitId],
        docDir,
        "Restoring original jj working copy",
      );
    }
  } else if (vcs === "git") {
    const porcelain = runSyncOrThrow(["git", "status", "--porcelain"], docDir, "Checking git status");
    if (porcelain.length > 0) {
      throw new Error(
        "Working tree has uncommitted git changes. Commit or stash your changes before running " +
          "'prozen pull --all-branches' in git mode (or run with --dry-run to preview diffs).",
      );
    }

    const baseCommit = runSyncOrThrow(["git", "rev-parse", "HEAD"], docDir, "Reading git HEAD");
    const symProc = Bun.spawnSync(["git", "symbolic-ref", "--short", "HEAD"], {
      cwd: docDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const origBranch =
      symProc.exitCode === 0 ? new TextDecoder().decode(symProc.stdout).trim() : null;

    if (origBranch && prepared.some((p) => p.entry.vcsBranch === origBranch)) {
      throw new Error(
        `Target git branch "${origBranch}" collides with the currently checked-out branch. ` +
          `Use --branch-prefix (default: "prozen/") to avoid overwriting "${origBranch}".`,
      );
    }

    const gitIdentityFlags = getGitIdentityFlags(docDir);

    try {
      for (const item of prepared) {
        for (const anchorId of item.plan.anchorAliases) {
          if (!revToLocalCommit.has(anchorId)) {
            revToLocalCommit.set(anchorId, baseCommit);
            revToLocalFiles.set(anchorId, new Map(localSnapshot));
          }
        }

        let tipCommit =
          (item.plan.anchorRevId && revToLocalCommit.get(item.plan.anchorRevId)) || baseCommit;
        let currentLocal = new Map(
          (item.plan.anchorRevId && revToLocalFiles.get(item.plan.anchorRevId)) || localSnapshot,
        );
        let branchCommits = 0;
        let checkedOutBranch = false;

        for (const step of item.plan.steps) {
          const existingCommit = revToLocalCommit.get(step.revisionId);
          if (existingCommit && !isSquash) {
            tipCommit = existingCommit;
            currentLocal = new Map(revToLocalFiles.get(step.revisionId) ?? currentLocal);
            continue;
          }

          const parentCommit =
            (!isSquash && step.parentRevId && revToLocalCommit.get(step.parentRevId)) || tipCommit;
          const parentFiles =
            (!isSquash && step.parentRevId && revToLocalFiles.get(step.parentRevId)) ||
            currentLocal;

          const mergedStep = mergeStepOntoLocal(step, parentFiles, docDir);
          if (mergedStep.conflictedFiles.length > 0) {
            item.entry.conflictedRevisionId = step.revisionId;
            item.entry.conflictedFiles = Array.from(
              new Set([...item.entry.conflictedFiles, ...mergedStep.conflictedFiles]),
            );
            options.onLog?.(
              `Stopped replay for branch "${item.entry.branchId}" at ${step.revisionId} due to merge conflicts in: ${mergedStep.conflictedFiles.join(", ")}`,
            );
            break;
          }

          if (!checkedOutBranch) {
            runSyncOrThrow(
              ["git", "checkout", "-B", item.entry.vcsBranch, parentCommit],
              docDir,
              `Creating git branch "${item.entry.vcsBranch}"`,
            );
            checkedOutBranch = true;
          }

          for (const w of mergedStep.pendingWrites) {
            mkdirSync(dirname(w.absPath), { recursive: true });
            writeFileSync(w.absPath, w.content, "utf8");
          }
          if (mergedStep.pendingWrites.length > 0) {
            runSyncOrThrow(
              ["git", "add", "--", ...mergedStep.pendingWrites.map((w) => w.absPath)],
              docDir,
              `Staging files for git branch "${item.entry.vcsBranch}"`,
            );
          }

          const commitMsg = formatReplayCommitMessage(step, item.exported.sessionId, isSquash);
          runSyncOrThrow(
            ["git", ...gitIdentityFlags, "commit", "--allow-empty", "-m", commitMsg],
            docDir,
            `Committing git branch "${item.entry.vcsBranch}" (${step.revisionId})`,
            isSquash ? undefined : commitAuthorEnvForGit(step),
          );
          const newCommit = runSyncOrThrow(
            ["git", "rev-parse", "HEAD"],
            docDir,
            `Reading git commit ID for "${item.entry.vcsBranch}"`,
          );

          tipCommit = newCommit;
          currentLocal = mergedStep.nextLocal;
          branchCommits++;
          if (!isSquash) {
            for (const cid of step.coveredRevIds) {
              revToLocalCommit.set(cid, newCommit);
              revToLocalFiles.set(cid, new Map(currentLocal));
            }
          }
        }

        if (!checkedOutBranch) {
          runSyncOrThrow(
            ["git", "checkout", "-B", item.entry.vcsBranch, tipCommit],
            docDir,
            `Creating git branch "${item.entry.vcsBranch}"`,
          );
        }

        item.entry.replayedCommits = branchCommits;
        options.onLog?.(
          `Created git branch "${item.entry.vcsBranch}" from Prozen branch "${item.entry.branchId}" (${branchCommits} commit(s)).`,
        );
      }
    } finally {
      runSyncOrThrow(
        ["git", "checkout", origBranch ?? baseCommit],
        docDir,
        "Restoring original git branch",
      );
    }
  }

  if (record && revToLocalCommit.size > 0) {
    const nextPulledByBranch = { ...(record.lastPulledRevByBranch ?? {}) };
    for (const item of prepared) {
      if (item.entry.conflictedFiles.length === 0) {
        nextPulledByBranch[item.entry.branchId] = item.entry.revisionId;
      }
    }
    const nextRevCommits = {
      ...(record.pulledRevCommits ?? {}),
      ...Object.fromEntries(revToLocalCommit.entries()),
    };
    savePublishedSession(
      {
        ...record,
        lastPulledRevByBranch: nextPulledByBranch,
        pulledRevCommits: nextRevCommits,
      },
      options.configDir,
    );
  }

  return {
    sessionId: history.sessionId,
    rootFile: history.rootFile,
    docDir,
    vcs,
    wroteVcs: true,
    branches: prepared.map((p) => p.entry),
  };
}

// --- Command 3: `prozen log` ---

export async function fetchRelayLog(options: FetchLogOptions): Promise<RelayHistoryPayload> {
  const { sessionId, relay } = resolveRelayConfigForTarget(
    options.target,
    "log",
    options.relay,
    options.configDir,
  );
  const res = await fetch(
    `${relay.relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}/log`,
    {
      method: "GET",
      headers: buildAdminHeaders(relay),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Relay log failed (${res.status}): ${errText}`);
  }
  return (await res.json()) as RelayHistoryPayload;
}

/**
 * Format a `RelayHistoryPayload` DAG into a clean ASCII tree with branch tips, kind tags,
 * verified authors, diff stats, and revision messages.
 */
export function formatRevisionTreeAscii(history: RelayHistoryPayload): string {
  const lines: string[] = [];
  lines.push(`Session: ${history.sessionId} (${history.rootFile})`);
  lines.push(
    `Branches: ${history.branches.map((b) => `${b.id}@${b.headRevisionId}`).join(", ") || "(none)"}`,
  );
  lines.push("");

  const childrenMap = new Map<string | null, RelayRevisionSummary[]>();
  for (const rev of history.revisions) {
    const key = rev.parentId ?? null;
    const list = childrenMap.get(key) ?? [];
    list.push(rev);
    childrenMap.set(key, list);
  }
  for (const list of childrenMap.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  const branchHeads = new Map<string, string[]>();
  for (const b of history.branches) {
    const list = branchHeads.get(b.headRevisionId) ?? [];
    list.push(b.id);
    branchHeads.set(b.headRevisionId, list);
  }

  const formatNode = (rev: RelayRevisionSummary): string => {
    const heads = branchHeads.get(rev.id);
    const headTag = heads && heads.length > 0 ? ` [${heads.join(", ")}]` : "";
    const stats = `+${rev.stats.linesAdded}/-${rev.stats.linesRemoved}`;
    const authors = rev.authors.length > 0 ? rev.authors.join(", ") : "unknown";
    const msg = rev.message ? ` — "${rev.message}"` : "";
    const restored = rev.restoredFrom ? ` (restored from ${rev.restoredFrom})` : "";
    return `${rev.id} (${rev.kind})${headTag} [${stats}] by ${authors}${msg}${restored}`;
  };

  const visited = new Set<string>();
  const walk = (rev: RelayRevisionSummary, prefix: string, isLast: boolean, isRoot: boolean) => {
    if (visited.has(rev.id)) return;
    visited.add(rev.id);
    const connector = isRoot ? "* " : isLast ? "└─ " : "├─ ";
    lines.push(`${prefix}${connector}${formatNode(rev)}`);

    const children = childrenMap.get(rev.id) ?? [];
    const childPrefix = isRoot ? "" : prefix + (isLast ? "   " : "│  ");
    children.forEach((child, idx) => {
      walk(child, childPrefix, idx === children.length - 1, false);
    });
  };

  const roots = childrenMap.get(null) ?? [];
  roots.forEach((root, idx) => walk(root, "", idx === roots.length - 1, true));

  // Fallback for any disconnected revisions
  for (const rev of history.revisions) {
    if (!visited.has(rev.id)) {
      walk(rev, "", true, true);
    }
  }

  return lines.join("\n");
}

// --- Command 4: `prozen revoke` ---

export async function revokeRelaySession(options: RevokeSessionOptions): Promise<{
  sessionId: string;
  revoked: boolean;
}> {
  const { sessionId, relay, record } = resolveRelayConfigForTarget(
    options.target,
    "revoke",
    options.relay,
    options.configDir,
  );
  const res = await fetch(
    `${relay.relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "DELETE",
      headers: buildAdminHeaders(relay),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Relay revoke failed (${res.status}): ${errText}`);
  }
  const body = (await res.json().catch(() => null)) as
    | { summary?: RelaySessionIndexEntry }
    | null;
  const nowIso = new Date().toISOString();
  if (record) {
    savePublishedSession(
      {
        ...record,
        revoked: true,
        revokedAt: nowIso,
        updatedAt: nowIso,
      },
      options.configDir,
    );
  } else {
    savePublishedSession(
      {
        sessionId,
        relayUrl: relay.relayUrl,
        rootFile: body?.summary?.rootFile ?? "",
        docDir: "",
        title: body?.summary?.title,
        createdAt: nowIso,
        updatedAt: nowIso,
        revoked: true,
        revokedAt: nowIso,
      },
      options.configDir,
    );
  }
  return { sessionId, revoked: true };
}

// --- Command 5: `prozen restore` ---

export async function restoreRelaySession(
  options: RestoreSessionOptions,
): Promise<RestoreSessionResult> {
  const { sessionId, relay, record } = resolveRelayConfigForTarget(
    options.target,
    "restore",
    options.relay,
    options.configDir,
  );
  const patch: Record<string, unknown> = { revoked: false };
  if (options.expiresAt !== undefined) {
    patch.expiresAt = options.expiresAt;
  }

  const res = await fetch(
    `${relay.relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}/access`,
    {
      method: "PATCH",
      headers: buildAdminHeaders(relay, { "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Relay restore failed (${res.status}): ${errText}`);
  }

  const body = (await res.json().catch(() => null)) as
    | {
        accessPolicy?: { editToken?: string; commentToken?: string; viewToken?: string };
        summary?: RelaySessionIndexEntry;
      }
    | null;
  const nowIso = new Date().toISOString();
  const editToken = body?.accessPolicy?.editToken ?? record?.editToken;
  const commentToken = body?.accessPolicy?.commentToken ?? record?.commentToken;
  const viewToken = body?.accessPolicy?.viewToken ?? record?.viewToken;

  savePublishedSession(
    {
      sessionId,
      relayUrl: relay.relayUrl,
      rootFile: record?.rootFile || body?.summary?.rootFile || "",
      docDir: record?.docDir ?? "",
      serveRoot: record?.serveRoot,
      title: record?.title || body?.summary?.title,
      createdAt: record?.createdAt ?? nowIso,
      updatedAt: nowIso,
      revoked: false,
      revokedAt: undefined,
      editToken,
      commentToken,
      viewToken,
      lastPulledRevByBranch: record?.lastPulledRevByBranch,
      pulledRevCommits: record?.pulledRevCommits,
    },
    options.configDir,
  );

  const shareUrl = `${relay.relayUrl}/s/${encodeURIComponent(sessionId)}`;
  return {
    sessionId,
    relayUrl: relay.relayUrl,
    shareUrl,
    editUrl: editToken ? `${shareUrl}?token=${encodeURIComponent(editToken)}` : undefined,
    commentUrl: commentToken ? `${shareUrl}?token=${encodeURIComponent(commentToken)}` : undefined,
    viewUrl: viewToken ? `${shareUrl}?token=${encodeURIComponent(viewToken)}` : undefined,
    restored: true,
  };
}

// --- Command 5b: `prozen access` ---

export async function getRelayAccess(options: {
  target: string;
  relay?: Partial<RelayConnectionConfig>;
  configDir?: string;
}): Promise<RelayAccessInfo> {
  const { sessionId, relay } = resolveRelayConfigForTarget(
    options.target,
    "access",
    options.relay,
    options.configDir,
  );
  const res = await fetch(
    `${relay.relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}/access`,
    {
      method: "GET",
      headers: buildAdminHeaders(relay),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Relay access query failed (${res.status}): ${errText}`);
  }
  const body = (await res.json()) as {
    accessPolicy: RelayAccessPolicyData;
    branches?: RelayBranchInfo[];
    summary?: RelaySessionIndexEntry;
  };
  return {
    sessionId,
    relayUrl: relay.relayUrl,
    accessPolicy: body.accessPolicy,
    branches: body.branches ?? [],
    summary: body.summary,
  };
}

export async function updateRelayAccess(
  options: UpdateRelayAccessOptions,
): Promise<RelayAccessInfo> {
  const current = await getRelayAccess({
    target: options.target,
    relay: options.relay,
    configDir: options.configDir,
  });
  const { sessionId, relay } = resolveRelayConfigForTarget(
    options.target,
    "access",
    options.relay,
    options.configDir,
  );

  const cur = current.accessPolicy;
  const dedup = (arr: string[]) =>
    Array.from(new Set(arr.map((e) => e.trim().toLowerCase()).filter(Boolean)));

  let editors = options.editors !== undefined ? dedup(options.editors) : dedup(cur.editors ?? []);
  let commenters =
    options.commenters !== undefined ? dedup(options.commenters) : dedup(cur.commenters ?? []);
  let viewers = options.viewers !== undefined ? dedup(options.viewers) : dedup(cur.viewers ?? []);

  const removeFromAllRoles = (email: string) => {
    editors = editors.filter((e) => e !== email);
    commenters = commenters.filter((e) => e !== email);
    viewers = viewers.filter((e) => e !== email);
  };

  for (const e of dedup(options.addEditors ?? [])) {
    removeFromAllRoles(e);
    editors.push(e);
  }
  for (const e of dedup(options.addCommenters ?? [])) {
    removeFromAllRoles(e);
    commenters.push(e);
  }
  for (const e of dedup(options.addViewers ?? [])) {
    removeFromAllRoles(e);
    viewers.push(e);
  }

  const nextPerms: Record<string, CollaboratorPermissionOverride> = {};
  for (const [k, v] of Object.entries(cur.collaboratorPermissions ?? {})) {
    nextPerms[k.trim().toLowerCase()] = { ...v };
  }

  for (const e of dedup(options.removeEmails ?? [])) {
    removeFromAllRoles(e);
    delete nextPerms[e];
  }

  for (const resetEmail of dedup(options.resetGrants ?? [])) {
    if (resetEmail === "all" || resetEmail === "*") {
      for (const k of Object.keys(nextPerms)) delete nextPerms[k];
    } else {
      delete nextPerms[resetEmail];
    }
  }

  const hostNorm = (options.hostEmail ?? cur.hostEmail ?? "").trim().toLowerCase();
  for (const grant of options.grants ?? []) {
    const norm = grant.email.trim().toLowerCase();
    if (grant.role) {
      removeFromAllRoles(norm);
      if (grant.role === "editor") editors.push(norm);
      else if (grant.role === "commenter") commenters.push(norm);
      else if (grant.role === "viewer") viewers.push(norm);
    } else {
      const hasRole =
        norm === hostNorm ||
        editors.includes(norm) ||
        commenters.includes(norm) ||
        viewers.includes(norm);
      if (!hasRole) {
        throw new Error(
          `Collaborator "${norm}" in --grant does not have a role on session "${sessionId}". ` +
            `Pass --add-commenter ${norm} (or --add-viewer / --add-editor) or include a role in --grant (e.g. --grant ${norm}:commenter,all-branches).`,
        );
      }
    }
    if (Object.keys(grant.override).length > 0) {
      nextPerms[norm] = {
        ...(nextPerms[norm] ?? {}),
        ...grant.override,
      };
    }
  }

  const patch: Partial<RelayAccessPolicyData> = {
    editors,
    commenters,
    viewers,
    collaboratorPermissions: nextPerms,
  };
  if (options.hostEmail !== undefined) patch.hostEmail = options.hostEmail;
  if (options.requireToken !== undefined) patch.requireToken = options.requireToken;
  if (options.expiresAt !== undefined) patch.expiresAt = options.expiresAt;
  if (options.commenterBranches !== undefined) patch.commenterBranches = options.commenterBranches;
  if (options.commenterHistory !== undefined) patch.commenterHistory = options.commenterHistory;
  if (options.commenterCommentLevel !== undefined) {
    patch.commenterCommentLevel = options.commenterCommentLevel;
  }
  if (options.viewerBranches !== undefined) patch.viewerBranches = options.viewerBranches;
  if (options.viewerHistory !== undefined) patch.viewerHistory = options.viewerHistory;

  const res = await fetch(
    `${relay.relayUrl}/admin/sessions/${encodeURIComponent(sessionId)}/access`,
    {
      method: "PATCH",
      headers: buildAdminHeaders(relay, { "Content-Type": "application/json" }),
      body: JSON.stringify(patch),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Relay access update failed (${res.status}): ${errText}`);
  }
  const body = (await res.json()) as {
    accessPolicy: RelayAccessPolicyData;
    summary?: RelaySessionIndexEntry;
  };
  return {
    sessionId,
    relayUrl: relay.relayUrl,
    accessPolicy: body.accessPolicy,
    branches: current.branches,
    summary: body.summary ?? current.summary,
  };
}

function formatScope(scope: BranchAccessScope | undefined, fallback: BranchAccessScope): string {
  const norm = normalizeBranchScope(scope, fallback);
  return Array.isArray(norm) ? norm.join(", ") : norm;
}

export function formatAccessPolicySummary(info: RelayAccessInfo): string {
  const p = info.accessPolicy;
  const status = computeSessionStatus(Boolean(p.revoked), p.expiresAt);
  const lines: string[] = [
    `Access policy for session "${info.sessionId}":`,
    `  Status:     ${status}${p.expiresAt ? ` (expires: ${p.expiresAt})` : " (expires: never)"}`,
    `  Host:       ${p.hostEmail || "(unset)"}`,
    `  Branches:   ${info.branches.length > 0 ? info.branches.map((b) => b.id).join(", ") : "main"}`,
    `  Editors:    ${p.editors.length > 0 ? p.editors.join(", ") : "(none)"}`,
    `  Commenters: ${p.commenters.length > 0 ? p.commenters.join(", ") : "(none)"}`,
    `  Viewers:    ${p.viewers.length > 0 ? p.viewers.join(", ") : "(none)"}`,
    `  Token gate: ${p.requireToken ? "required (OAuth + invite token)" : "optional"}`,
    "",
    "  Role defaults:",
    `    editor:    branches=all, history=yes, comments=moderate`,
    `    commenter: branches=${formatScope(p.commenterBranches, "main")}, history=${p.commenterHistory === false ? "no" : "yes"}, comments=${p.commenterCommentLevel ?? "own"}`,
    `    viewer:    branches=${formatScope(p.viewerBranches, "main")}, history=${p.viewerHistory === true ? "yes" : "no"}, comments=none`,
  ];

  const perms = p.collaboratorPermissions ?? {};
  const entries = Object.entries(perms).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length > 0) {
    lines.push("", "  Per-collaborator overrides:");
    const padWidth = Math.max(...entries.map(([e]) => e.length)) + 1;
    for (const [email, ov] of entries) {
      const parts: string[] = [];
      if (ov.branches !== undefined) parts.push(`branches=${formatScope(ov.branches, "main")}`);
      if (ov.canViewHistory !== undefined) parts.push(`history=${ov.canViewHistory ? "yes" : "no"}`);
      if (ov.commentLevel !== undefined) parts.push(`comments=${ov.commentLevel}`);
      const role = p.editors.includes(email)
        ? "editor"
        : p.commenters.includes(email)
          ? "commenter"
          : p.viewers.includes(email)
            ? "viewer"
            : "unassigned";
      lines.push(`    ${`${email}:`.padEnd(padWidth + 1)} [${role}] ${parts.join(", ")}`);
    }
  }

  return lines.join("\n");
}

// --- Command 6: `prozen ls` ---

function computeSessionStatus(
  revoked: boolean,
  expiresAt?: string | null,
): "active" | "revoked" | "expired" {
  if (revoked) return "revoked";
  if (expiresAt) {
    const exp = Date.parse(expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now()) return "expired";
  }
  return "active";
}

export async function listRelaySessions(
  options: ListSessionsOptions = {},
): Promise<{
  sessions: ListedRelaySession[];
  remoteChecked: boolean;
  remoteError?: string;
}> {
  const reg = readPublishedRegistry(options.configDir);
  const byId = new Map<string, ListedRelaySession>();

  for (const rec of Object.values(reg.sessions)) {
    const relayUrl = normalizeRelayUrl(rec.relayUrl);
    const shareUrl = relayUrl
      ? `${relayUrl}/s/${encodeURIComponent(rec.sessionId)}`
      : `/s/${encodeURIComponent(rec.sessionId)}`;
    const revoked = Boolean(rec.revoked);
    byId.set(rec.sessionId, {
      sessionId: rec.sessionId,
      relayUrl,
      shareUrl,
      rootFile: rec.rootFile || rec.title || "(unknown)",
      title: rec.title,
      status: computeSessionStatus(revoked),
      revoked,
      updatedAt: rec.updatedAt,
      source: "local",
      hasTokens: Boolean(rec.editToken || rec.commentToken || rec.viewToken),
    });
  }

  let remoteChecked = false;
  let remoteError: string | undefined;

  if (!options.localOnly) {
    const resolved = resolveEffectiveRelayConnection(options.relay, options.configDir);
    if (resolved.relayUrl && resolved.hostToken) {
      try {
        const res = await fetch(`${resolved.relayUrl}/admin/sessions`, {
          method: "GET",
          headers: buildAdminHeaders({
            relayUrl: resolved.relayUrl,
            hostToken: resolved.hostToken,
            headers: resolved.headers,
          }),
        });
        if (res.ok) {
          remoteChecked = true;
          const payload = (await res.json()) as { sessions?: RelaySessionIndexEntry[] };
          for (const entry of payload.sessions ?? []) {
            if (!entry || typeof entry.sessionId !== "string") continue;
            const existing = byId.get(entry.sessionId);
            const shareUrl = `${resolved.relayUrl}/s/${encodeURIComponent(entry.sessionId)}`;
            const status = computeSessionStatus(Boolean(entry.revoked), entry.expiresAt);
            byId.set(entry.sessionId, {
              sessionId: entry.sessionId,
              relayUrl: resolved.relayUrl,
              shareUrl,
              rootFile: existing?.rootFile || entry.rootFile || "(unknown)",
              title: entry.title ?? existing?.title,
              status,
              revoked: Boolean(entry.revoked),
              expiresAt: entry.expiresAt ?? null,
              branchCount: entry.branchCount,
              updatedAt: entry.updatedAt || existing?.updatedAt || "",
              source: existing ? "local+remote" : "remote",
              hasTokens: existing?.hasTokens ?? false,
            });
          }
        } else if (res.status !== 404) {
          remoteError = `Remote relay returned HTTP ${res.status}`;
        }
      } catch (err) {
        remoteError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  const statusOrder: Record<ListedRelaySession["status"], number> = {
    active: 0,
    expired: 1,
    revoked: 2,
  };
  const sessions = Array.from(byId.values()).sort((a, b) => {
    const sDiff = statusOrder[a.status] - statusOrder[b.status];
    if (sDiff !== 0) return sDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return { sessions, remoteChecked, remoteError };
}

export function formatSessionListTable(sessions: ListedRelaySession[]): string {
  if (sessions.length === 0) {
    return "No published Prozen sessions found.\nPublish a document with: prozen publish <document.qmd>";
  }
  const rows = sessions.map((s) => {
    const branches = typeof s.branchCount === "number" ? `${s.branchCount} br` : "-";
    const doc = s.rootFile.startsWith(process.cwd() + "/")
      ? s.rootFile.slice(process.cwd().length + 1)
      : s.rootFile;
    return [s.sessionId, s.status, branches, doc, s.shareUrl];
  });
  const headers = ["SESSION ID", "STATUS", "BRANCHES", "DOCUMENT", "URL"];
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)),
  );
  const pad = (cols: string[]) =>
    cols.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();
  return [
    pad(headers),
    pad(widths.map((w) => "-".repeat(w))),
    ...rows.map((r) => pad(r)),
  ].join("\n");
}

// --- Command 7: `prozen relay reset` ---

export interface ResetRelayOptions {
  /** Must be true to execute destructive wipe; when false returns a dry-run plan. */
  yes?: boolean;
  /** Optional single session ID or `.qmd` path to purge instead of resetting the entire relay. */
  session?: string;
  /** Keep local `~/.config/prozen/published.json` entries intact. */
  keepLocal?: boolean;
  relay?: Partial<RelayConnectionConfig>;
  configDir?: string;
  onLog?: (line: string) => void;
  fetchFn?: typeof fetch;
}

export interface ResetRelayResult {
  dryRun: boolean;
  relayUrl: string;
  scope: "all" | "session";
  targetSessions: string[];
  purgedSessions: number;
  purgedAssets: number;
  removedLocalEntries: number;
  warnings: string[];
}

/**
 * Wipe published sessions (Durable Object SQLite history, branches, comments) and
 * R2/storage assets so you can start fresh WITHOUT tearing down the Cloudflare Worker,
 * custom domain, R2 bucket, Zero Trust Access configuration, or `~/.config/prozen/relay.json`.
 */
export async function resetRelayData(options: ResetRelayOptions = {}): Promise<ResetRelayResult> {
  const doFetch = options.fetchFn ?? fetch;
  const warnings: string[] = [];

  let relayUrl: string;
  let relay: RelayConnectionConfig;
  let targetSessions: string[] = [];
  const scope: "all" | "session" = options.session ? "session" : "all";

  if (options.session) {
    const resolved = resolveRelayConfigForTarget(
      options.session,
      "reset",
      options.relay,
      options.configDir,
    );
    relayUrl = resolved.relay.relayUrl;
    relay = resolved.relay;
    targetSessions = [resolved.sessionId];
  } else {
    const resolved = resolveEffectiveRelayConnection(options.relay, options.configDir);
    if (!resolved.relayUrl) {
      throw new Error(
        "Missing relay URL. Configure one via 'prozen relay config --url <url> --token <token>', set PROZEN_RELAY_URL, or pass --relay <url>.",
      );
    }
    if (!resolved.hostToken) {
      throw new Error(
        "Missing relay host token. Configure one via 'prozen relay config', set PROZEN_RELAY_TOKEN, or pass --token <secret>.",
      );
    }
    relayUrl = resolved.relayUrl;
    relay = {
      relayUrl: resolved.relayUrl,
      hostToken: resolved.hostToken,
      headers: resolved.headers,
    };

    const sessionSet = new Set<string>();
    const reg = readPublishedRegistry(options.configDir);
    for (const rec of Object.values(reg.sessions)) {
      if (normalizeRelayUrl(rec.relayUrl) === relayUrl) {
        sessionSet.add(rec.sessionId);
      }
    }

    // Also query remote `/admin/sessions` index so sessions published from other machines are wiped too
    try {
      const idxRes = await doFetch(`${relayUrl}/admin/sessions`, {
        method: "GET",
        headers: buildAdminHeaders(relay),
      });
      if (idxRes.ok) {
        const payload = (await idxRes.json()) as { sessions?: RelaySessionIndexEntry[] };
        for (const s of payload.sessions ?? []) {
          if (s && typeof s.sessionId === "string" && s.sessionId) {
            sessionSet.add(s.sessionId);
          }
        }
      } else if (idxRes.status !== 404) {
        warnings.push(`Could not list remote sessions (HTTP ${idxRes.status}).`);
      }
    } catch (err) {
      warnings.push(
        `Could not reach remote session index (${err instanceof Error ? err.message : String(err)}).`,
      );
    }

    targetSessions = Array.from(sessionSet).sort();
  }

  if (!options.yes) {
    return {
      dryRun: true,
      relayUrl,
      scope,
      targetSessions,
      purgedSessions: 0,
      purgedAssets: 0,
      removedLocalEntries: 0,
      warnings,
    };
  }

  let purgedSessions = 0;
  for (const sid of targetSessions) {
    options.onLog?.(`Purging session "${sid}" history & branches...`);
    try {
      const delRes = await doFetch(
        `${relayUrl}/admin/sessions/${encodeURIComponent(sid)}?purge=1`,
        {
          method: "DELETE",
          headers: buildAdminHeaders(relay),
        },
      );
      if (delRes.ok) {
        purgedSessions++;
      } else if (delRes.status !== 404) {
        warnings.push(`Session "${sid}" purge returned HTTP ${delRes.status}.`);
      }
    } catch (err) {
      warnings.push(
        `Failed to purge session "${sid}" (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
  }

  // Only purge the shared asset bucket when resetting the entire relay (never on single-session purge)
  let purgedAssets = 0;
  if (scope === "all") {
    options.onLog?.(`Purging all stored Pass-1 assets & index entries via ${relayUrl}/admin/assets...`);
    try {
      for (let page = 0; page < 20; page++) {
        const res = await doFetch(`${relayUrl}/admin/assets`, {
          method: "DELETE",
          headers: buildAdminHeaders(relay),
        });
        if (!res.ok) {
          warnings.push(
            `Asset purge returned HTTP ${res.status} (re-deploy Worker if older than DELETE /admin/assets).`,
          );
          break;
        }
        const json = (await res.json().catch(() => null)) as
          | { ok?: boolean; deleted?: number; truncated?: boolean }
          | null;
        if (!json || typeof json.deleted !== "number") break;
        purgedAssets += json.deleted;
        if (!json.truncated) break;
      }
    } catch (err) {
      warnings.push(
        `Asset purge failed (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
  }

  let removedLocalEntries = 0;
  if (!options.keepLocal) {
    if (scope === "session") {
      for (const sid of targetSessions) {
        if (removePublishedSession(sid, options.configDir)) {
          removedLocalEntries++;
        }
      }
    } else {
      removedLocalEntries = removePublishedSessionsByRelayUrl(relayUrl, options.configDir);
    }
  }

  return {
    dryRun: false,
    relayUrl,
    scope,
    targetSessions,
    purgedSessions,
    purgedAssets,
    removedLocalEntries,
    warnings,
  };
}
