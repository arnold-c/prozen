import diff from "fast-diff";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import {
  type ProzenCommentAnchor,
  type ProzenCommentReply,
  type ProzenUserIdentity,
  CRDT_MSG_AWARENESS,
  CRDT_MSG_SYNC,
} from "./protocol.ts";
import {
  isFenceClose,
  normalizeLineEndings,
  parseFenceOpen,
  scanQuartoDocument,
  splitByIncludes,
} from "./scanner.ts";
import { sha256 } from "./sha256.ts";

export { Y, syncProtocol, awarenessProtocol, encoding, decoding };

export const CRDT_SCHEMA_VERSION = 1 as const;
export const CRDT_FILES_KEY = "files" as const;
export const CRDT_COMMENTS_KEY = "comments" as const;
export const CRDT_META_KEY = "meta" as const;

export interface SliceAnchors {
  startRel: Y.RelativePosition;
  endRel: Y.RelativePosition;
}

export interface OffsetRange {
  startOffset: number;
  endOffset: number;
}

export interface LineRange {
  /** 1-based inclusive start line */
  startLine: number;
  /** 1-based exclusive end line (matches markdown-it token.map + 1) */
  endLine: number;
}

export function getFilesMap(doc: Y.Doc): Y.Map<Y.Text> {
  return doc.getMap<Y.Text>(CRDT_FILES_KEY);
}

/**
 * Reserved root Y.Array for future Hypothes.is-style anchored annotations/comments.
 * Each entry can reference a `files.get(file)` Y.Text via encoded Y.RelativePositions.
 */
export function getCommentsArray(doc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return doc.getArray<Y.Map<unknown>>(CRDT_COMMENTS_KEY);
}

export function getMetaMap(doc: Y.Doc): Y.Map<unknown> {
  return doc.getMap<unknown>(CRDT_META_KEY);
}

/**
 * Retrieve the Y.Text for `relFile`, creating and populating it if absent.
 */
export function getOrCreateFileText(
  doc: Y.Doc,
  relFile: string,
  initialContent = "",
  origin?: unknown,
): Y.Text {
  const files = getFilesMap(doc);
  const existing = files.get(relFile);
  if (existing) return existing;

  const yText = new Y.Text();
  const normalized = normalizeLineEndings(initialContent);
  doc.transact(() => {
    if (normalized.length > 0) {
      yText.insert(0, normalized);
    }
    files.set(relFile, yText);
  }, origin);
  return yText;
}

/**
 * Apply a minimal character-level diff from `yText`'s current content to `nextContent`.
 * Preserves Y.RelativePosition anchors (active block editors, remote cursors, future comments)
 * everywhere outside the actually modified spans.
 *
 * Returns `true` if `yText` was modified, `false` if already identical.
 */
export function applyTextDiffToYText(
  yText: Y.Text,
  nextContent: string,
  origin?: unknown,
): boolean {
  const prev = yText.toString();
  const next = normalizeLineEndings(nextContent);
  if (prev === next) return false;

  const diffs = diff(prev, next);
  const doc = yText.doc;
  const applyOps = () => {
    let index = 0;
    for (const [op, chunk] of diffs) {
      if (op === diff.EQUAL) {
        index += chunk.length;
      } else if (op === diff.DELETE) {
        yText.delete(index, chunk.length);
      } else if (op === diff.INSERT) {
        yText.insert(index, chunk);
        index += chunk.length;
      }
    }
  };

  if (doc) {
    doc.transact(applyOps, origin);
  } else {
    applyOps();
  }
  return true;
}

/**
 * Convert a 1-based half-open line range `[startLine, endLine)` (matching `data-prozen-line`
 * and `data-prozen-line-end`) into character offsets `[startOffset, endOffset)` inside `text`.
 *
 * Excludes the trailing `\n` on the final line so an inline block editor does not display
 * an extra blank line at the bottom while preserving separating blank lines outside the slice.
 */
export function lineRangeToOffsets(
  text: string,
  startLine1Based: number,
  endLineExclusive1Based: number,
): OffsetRange {
  const norm = normalizeLineEndings(text);
  const lines = norm.split("\n");
  const totalLines = lines.length;

  const startIdx = Math.max(0, Math.min(totalLines - 1, Math.floor(startLine1Based) - 1));
  const rawEndIdx = Math.max(startIdx + 1, Math.min(totalLines, Math.floor(endLineExclusive1Based) - 1));
  // Trim trailing blank lines inside the markdown-it token map if any (e.g. list items or tables)
  let endIdx = rawEndIdx;
  while (endIdx > startIdx + 1 && (lines[endIdx - 1] ?? "").trim() === "") {
    endIdx--;
  }

  let offset = 0;
  let startOffset = 0;
  let endOffset = norm.length;

  for (let i = 0; i < totalLines; i++) {
    const lineLen = lines[i]!.length;
    if (i === startIdx) {
      startOffset = offset;
    }
    if (i === endIdx - 1) {
      endOffset = offset + lineLen;
      break;
    }
    offset += lineLen + 1; // +1 for '\n'
  }

  return {
    startOffset: Math.max(0, Math.min(norm.length, startOffset)),
    endOffset: Math.max(startOffset, Math.min(norm.length, endOffset)),
  };
}

/**
 * Convert character offsets `[startOffset, endOffset]` inside `text` back to a 1-based
 * half-open line range `[startLine, endLine)`.
 */
export function offsetsToLineRange(
  text: string,
  startOffset: number,
  endOffset: number,
): LineRange {
  const norm = normalizeLineEndings(text);
  const clampedStart = Math.max(0, Math.min(norm.length, startOffset));
  const clampedEnd = Math.max(clampedStart, Math.min(norm.length, endOffset));

  let startLine = 1;
  for (let i = 0; i < clampedStart; i++) {
    if (norm[i] === "\n") startLine++;
  }

  let endLine = startLine;
  for (let i = clampedStart; i < clampedEnd; i++) {
    if (norm[i] === "\n") endLine++;
  }

  return {
    startLine,
    endLine: endLine + 1,
  };
}

/**
 * Create sticky Yjs RelativePosition anchors for an editable slice `[startOffset, endOffset)`
 * inside `yText`.
 *
 * - `startRel` uses `assoc = -1` (sticks to the character immediately before the slice, so
 *   insertions at the start of the slice stay inside `[startRel, endRel]`).
 * - `endRel` uses `assoc = 0` (sticks to the character immediately after the slice, e.g. the
 *   trailing `\n`, so insertions at the end of the slice stay inside `[startRel, endRel]`).
 */
export function createSliceAnchors(
  yText: Y.Text,
  startOffset: number,
  endOffset: number,
): SliceAnchors {
  const len = yText.length;
  const s = Math.max(0, Math.min(len, startOffset));
  const e = Math.max(s, Math.min(len, endOffset));
  return {
    startRel: Y.createRelativePositionFromTypeIndex(yText, s, -1),
    endRel: Y.createRelativePositionFromTypeIndex(yText, e, 0),
  };
}

/**
 * Create inward-sticky Yjs RelativePosition anchors for an anchored comment `[startOffset, endOffset)`.
 *
 * Unlike `createSliceAnchors` (which expands across boundary insertions for block editors),
 * comment anchors stick *inward* to the quoted text (`startRel` uses `assoc = 0`, `endRel`
 * uses `assoc = -1`). If the entire quoted passage is deleted and new text is typed at that
 * spot, the anchors cross/collapse to a single zero-width location rather than expanding over
 * the newly inserted text.
 */
export function createCommentAnchors(
  yText: Y.Text,
  startOffset: number,
  endOffset: number,
): SliceAnchors {
  const len = yText.length;
  const s = Math.max(0, Math.min(len, startOffset));
  const e = Math.max(s, Math.min(len, endOffset));
  if (e === s) {
    const pos = Y.createRelativePositionFromTypeIndex(yText, s, -1);
    return { startRel: pos, endRel: pos };
  }
  return {
    startRel: Y.createRelativePositionFromTypeIndex(yText, s, 0),
    endRel: Y.createRelativePositionFromTypeIndex(yText, e, -1),
  };
}

/**
 * Resolve sticky slice anchors back to current absolute offsets in `yText`.
 */
export function resolveSliceAnchors(
  doc: Y.Doc,
  yText: Y.Text,
  anchors: SliceAnchors,
): OffsetRange | null {
  const startAbs = Y.createAbsolutePositionFromRelativePosition(anchors.startRel, doc);
  const endAbs = Y.createAbsolutePositionFromRelativePosition(anchors.endRel, doc);
  if (!startAbs || !endAbs) return null;
  if (startAbs.type !== yText || endAbs.type !== yText) return null;

  const len = yText.length;
  const startOffset = Math.max(0, Math.min(len, startAbs.index));
  const endOffset = Math.max(startOffset, Math.min(len, endAbs.index));
  return { startOffset, endOffset };
}

// --- Binary WebSocket Frame Helpers ---

export function encodeSyncStep1Frame(doc: Y.Doc): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, CRDT_MSG_SYNC);
  syncProtocol.writeSyncStep1(encoder, doc);
  return encoding.toUint8Array(encoder);
}

export function encodeSyncUpdateFrame(update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, CRDT_MSG_SYNC);
  syncProtocol.writeUpdate(encoder, update);
  return encoding.toUint8Array(encoder);
}

export function encodeAwarenessUpdateFrame(
  awareness: awarenessProtocol.Awareness,
  clients: number[],
): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, CRDT_MSG_AWARENESS);
  encoding.writeVarUint8Array(
    encoder,
    awarenessProtocol.encodeAwarenessUpdate(awareness, clients),
  );
  return encoding.toUint8Array(encoder);
}

/**
 * Encode a Y.RelativePosition into a plain JSON-safe `number[]` for Yjs Awareness state.
 */
export function relPosToArray(rel: Y.RelativePosition): number[] {
  return Array.from(Y.encodeRelativePosition(rel));
}

/**
 * Decode a JSON-safe `number[]` from Yjs Awareness state back into a Y.RelativePosition.
 */
export function arrayToRelPos(arr: number[] | undefined): Y.RelativePosition | null {
  if (!arr || arr.length === 0) return null;
  try {
    return Y.decodeRelativePosition(new Uint8Array(arr));
  } catch {
    return null;
  }
}

/**
 * Extract all Quarto shortcodes (`{{< ... >}}`), raw format fences (```` ```{=...} ````),
 * and potentially active raw HTML tags/event handlers outside fenced code blocks.
 */
function extractProseSecuritySurface(rawText: string): {
  rawBlocks: string[];
  shortcodes: string[];
  dangerousHtmlCount: number;
} {
  const norm = normalizeLineEndings(rawText);
  const { frontmatter } = splitByIncludes(norm, true);
  const lines = norm.split("\n");
  const startIdx = frontmatter ? frontmatter.endLine + 1 : 0;

  const rawBlocks: string[] = [];
  const proseLines: string[] = [];
  let activeFence: {
    fenceChar: "`" | "~";
    fenceLen: number;
    isRawBlock: boolean;
    info: string;
    body: string[];
  } | null = null;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (activeFence) {
      if (isFenceClose(line, activeFence.fenceChar, activeFence.fenceLen)) {
        if (activeFence.isRawBlock) {
          rawBlocks.push(sha256(`${activeFence.info}\n${activeFence.body.join("\n")}`));
        }
        activeFence = null;
      } else {
        activeFence.body.push(line);
      }
      continue;
    }

    const fence = parseFenceOpen(line);
    if (fence) {
      const trimmedInfo = fence.info.trim();
      const isRawBlock = /^\{=[a-zA-Z0-9_-]+.*\}$/.test(trimmedInfo);
      activeFence = {
        fenceChar: fence.fenceChar,
        fenceLen: fence.fenceLen,
        isRawBlock,
        info: trimmedInfo,
        body: [],
      };
      continue;
    }

    proseLines.push(line);
  }

  // Handle unclosed raw block fence cleanly
  if (activeFence?.isRawBlock) {
    rawBlocks.push(sha256(`${activeFence.info}\n${activeFence.body.join("\n")}`));
  }

  const prose = proseLines.join("\n");

  // Strip backtick code spans so literal code examples like `` `{{< include >}}` `` don't false-trigger
  const proseWithoutCodeSpans = prose.replace(/(`+)([\s\S]*?)\1/g, " ");

  const shortcodes: string[] = [];
  const shortcodeRe = /\{\{<[\s\S]*?>\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = shortcodeRe.exec(proseWithoutCodeSpans)) !== null) {
    shortcodes.push(m[0]!.replace(/\s+/g, " ").trim());
  }

  // Detect dangerous active HTML elements / inline event handlers / javascript: URIs
  const dangerousMatches =
    proseWithoutCodeSpans.match(
      /<\s*(?:script|iframe|object|embed|applet|meta|base|link)\b|\bon[a-z]{2,}\s*=|\bjavascript\s*:/gi,
    ) ?? [];

  return {
    rawBlocks,
    shortcodes,
    dangerousHtmlCount: dangerousMatches.length,
  };
}

/**
 * Verify that an edit did not modify YAML frontmatter, `{{< include >}}` directives,
 * Quarto shortcodes, executable code cells, inline executable expressions, raw format
 * blocks (`{=html}`/`{=latex}`), or inject active HTML (`<script>`, `onerror=`, etc.).
 *
 * Enforced both on the remote relay AND locally during `prozen pull` for zero-trust safety.
 */
export function checkComputationsUnchanged(
  prevContent: string,
  nextContent: string,
  allowBareR = false,
): { ok: boolean; reason?: string } {
  const prevSplit = splitByIncludes(prevContent, true);
  const nextSplit = splitByIncludes(nextContent, true);

  const prevYaml = prevSplit.frontmatter?.yaml ?? null;
  const nextYaml = nextSplit.frontmatter?.yaml ?? null;
  if (prevYaml !== nextYaml) {
    return { ok: false, reason: "YAML frontmatter cannot be modified in prose-only mode" };
  }

  const prevIncludes = prevSplit.chunks
    .filter((c) => c.type === "include")
    .map((c) => c.targetPath);
  const nextIncludes = nextSplit.chunks
    .filter((c) => c.type === "include")
    .map((c) => c.targetPath);
  if (
    prevIncludes.length !== nextIncludes.length ||
    prevIncludes.some((p, i) => p !== nextIncludes[i])
  ) {
    return { ok: false, reason: "{{< include >}} directives cannot be modified in prose-only mode" };
  }

  const prevScan = scanQuartoDocument(prevContent, true, { allowBareR });
  const nextScan = scanQuartoDocument(nextContent, true, { allowBareR });

  if (prevScan.cells.length !== nextScan.cells.length) {
    return { ok: false, reason: "Executable code cells cannot be added or removed in prose-only mode" };
  }
  for (let i = 0; i < prevScan.cells.length; i++) {
    if (prevScan.cells[i]!.hash !== nextScan.cells[i]!.hash) {
      return { ok: false, reason: "Executable code cells cannot be modified in prose-only mode" };
    }
  }

  // Inline executable expressions: forbid introducing ANY new or altered inline code expression
  // (also scan with allowBareR = true so bare `r expr` cannot be smuggled in either).
  const prevInlineHashes = new Set<string>(prevScan.inlines.map((inl) => inl.hash));
  const nextScanStrict = allowBareR
    ? nextScan
    : scanQuartoDocument(nextContent, true, { allowBareR: true });
  const prevScanStrict = allowBareR
    ? prevScan
    : scanQuartoDocument(prevContent, true, { allowBareR: true });
  for (const inl of prevScanStrict.inlines) {
    prevInlineHashes.add(inl.hash);
  }
  for (const inl of nextScanStrict.inlines) {
    if (!prevInlineHashes.has(inl.hash)) {
      return {
        ok: false,
        reason: `Inline executable code (\`${inl.raw}\`) cannot be added or modified in prose-only mode`,
      };
    }
  }

  // Shortcodes (including div-embedded includes), raw `{=html}`/`{=latex}` blocks, and dangerous HTML
  const prevSurface = extractProseSecuritySurface(prevContent);
  const nextSurface = extractProseSecuritySurface(nextContent);

  if (
    prevSurface.rawBlocks.length !== nextSurface.rawBlocks.length ||
    prevSurface.rawBlocks.some((h, i) => h !== nextSurface.rawBlocks[i])
  ) {
    return { ok: false, reason: "Raw format blocks ({=html}, {=latex}, etc.) cannot be modified in prose-only mode" };
  }

  const prevShortcodeSet = new Set(prevSurface.shortcodes);
  for (const sc of nextSurface.shortcodes) {
    if (!prevShortcodeSet.has(sc)) {
      return { ok: false, reason: `Quarto shortcode (${sc}) cannot be added or modified in prose-only mode` };
    }
  }
  if (prevSurface.shortcodes.length !== nextSurface.shortcodes.length) {
    // Also prevent removing embedded {{< include ... >}} shortcodes
    const prevEmbIncludes = prevSurface.shortcodes.filter((s) => /^\{\{<\s*include\b/i.test(s));
    const nextEmbIncludes = nextSurface.shortcodes.filter((s) => /^\{\{<\s*include\b/i.test(s));
    if (
      prevEmbIncludes.length !== nextEmbIncludes.length ||
      prevEmbIncludes.some((s, i) => s !== nextEmbIncludes[i])
    ) {
      return { ok: false, reason: "Embedded {{< include >}} directives cannot be modified in prose-only mode" };
    }
  }

  if (nextSurface.dangerousHtmlCount > prevSurface.dangerousHtmlCount) {
    return { ok: false, reason: "Active HTML tags/scripts/event handlers cannot be added in prose-only mode" };
  }

  return { ok: true };
}

/**
 * Verify that `relFile` is strictly in the session's allowlisted watched `.qmd` file set
 * and does not attempt path traversal or unexpected file creation.
 */
export function isSafeWatchedFilePath(
  relFile: string,
  allowedFiles: ReadonlySet<string> | readonly string[],
): boolean {
  if (!relFile || relFile.includes("\0") || relFile.startsWith("/") || /^[a-zA-Z]:/.test(relFile)) {
    return false;
  }
  const set = allowedFiles instanceof Set ? allowedFiles : new Set(allowedFiles);
  return set.has(relFile);
}

/**
 * Batch prose-only validation across all files in a session snapshot.
 */
export function validateProseOnlyFiles(
  baseFiles: Record<string, string>,
  nextFiles: Record<string, string>,
  options: { allowBareR?: boolean } = {},
): { ok: true } | { ok: false; file: string; reason: string } {
  const allowed = new Set(Object.keys(baseFiles));

  for (const file of Object.keys(nextFiles)) {
    if (!isSafeWatchedFilePath(file, allowed)) {
      return { ok: false, file, reason: `Unexpected or disallowed file path: ${file}` };
    }
  }

  for (const file of allowed) {
    if (!(file in nextFiles)) {
      return { ok: false, file, reason: `Watched file cannot be deleted in prose-only mode: ${file}` };
    }
    const prev = baseFiles[file]!;
    const next = nextFiles[file]!;
    if (normalizeLineEndings(prev) === normalizeLineEndings(next)) continue;
    const check = checkComputationsUnchanged(prev, next, Boolean(options.allowBareR));
    if (!check.ok) {
      return { ok: false, file, reason: check.reason ?? "Computation/frontmatter change blocked" };
    }
  }

  return { ok: true };
}

// --- Anchored Comments CRDT Helpers (`comments: Y.Array`) ---

function makeCommentId(): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `cmt_${Date.now().toString(36)}_${rand}`;
}

export interface CreateAnchoredCommentInput {
  file: string;
  startOffset: number;
  endOffset: number;
  exactQuote: string;
  body: string;
  author: ProzenUserIdentity;
  id?: string;
  createdAt?: string;
}

/**
 * Append a new anchored comment thread to the session `Y.Doc`'s `comments` Y.Array
 * using sticky Yjs RelativePositions into `files.get(file)`.
 */
export function addAnchoredComment(
  doc: Y.Doc,
  input: CreateAnchoredCommentInput,
  origin?: unknown,
): ProzenCommentAnchor | null {
  const yText = getFilesMap(doc).get(input.file);
  if (!yText) return null;

  const anchors = createCommentAnchors(yText, input.startOffset, input.endOffset);
  const startRel = relPosToArray(anchors.startRel);
  const endRel = relPosToArray(anchors.endRel);
  const id = input.id ?? makeCommentId();
  const createdAt = input.createdAt ?? new Date().toISOString();

  const entry: ProzenCommentAnchor = {
    id,
    file: input.file,
    startRel,
    endRel,
    exactQuote: input.exactQuote,
    author: { ...input.author },
    createdAt,
    body: input.body,
    resolved: false,
    replies: [],
  };

  doc.transact(() => {
    const map = new Y.Map<unknown>();
    map.set("id", entry.id);
    map.set("file", entry.file);
    map.set("startRel", entry.startRel);
    map.set("endRel", entry.endRel);
    map.set("exactQuote", entry.exactQuote);
    map.set("author", entry.author);
    map.set("createdAt", entry.createdAt);
    map.set("body", entry.body);
    map.set("resolved", false);
    map.set("replies", new Y.Array<ProzenCommentReply>());
    getCommentsArray(doc).push([map]);
  }, origin);

  return entry;
}

function findCommentMapById(doc: Y.Doc, commentId: string): { map: Y.Map<unknown>; index: number } | null {
  const arr = getCommentsArray(doc);
  for (let i = 0; i < arr.length; i++) {
    const m = arr.get(i);
    if (m && m.get("id") === commentId) {
      return { map: m, index: i };
    }
  }
  return null;
}

export function replyToAnchoredComment(
  doc: Y.Doc,
  commentId: string,
  reply: { author: ProzenUserIdentity; body: string; id?: string; createdAt?: string },
  origin?: unknown,
): ProzenCommentReply | null {
  const found = findCommentMapById(doc, commentId);
  if (!found) return null;

  const item: ProzenCommentReply = {
    id: reply.id ?? `rep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    author: { ...reply.author },
    body: reply.body,
    createdAt: reply.createdAt ?? new Date().toISOString(),
  };

  doc.transact(() => {
    let replies = found.map.get("replies");
    if (!(replies instanceof Y.Array)) {
      const nextArr = new Y.Array<ProzenCommentReply>();
      if (Array.isArray(replies)) {
        nextArr.push(replies as ProzenCommentReply[]);
      }
      found.map.set("replies", nextArr);
      replies = nextArr;
    }
    (replies as Y.Array<ProzenCommentReply>).push([item]);
  }, origin);

  return item;
}

export function setCommentResolved(
  doc: Y.Doc,
  commentId: string,
  resolved: boolean,
  origin?: unknown,
): boolean {
  const found = findCommentMapById(doc, commentId);
  if (!found) return false;
  doc.transact(() => {
    found.map.set("resolved", resolved);
  }, origin);
  return true;
}

export function deleteAnchoredComment(doc: Y.Doc, commentId: string, origin?: unknown): boolean {
  const found = findCommentMapById(doc, commentId);
  if (!found) return false;
  doc.transact(() => {
    getCommentsArray(doc).delete(found.index, 1);
  }, origin);
  return true;
}

export function listAnchoredComments(doc: Y.Doc): ProzenCommentAnchor[] {
  const arr = getCommentsArray(doc);
  const out: ProzenCommentAnchor[] = [];
  for (let i = 0; i < arr.length; i++) {
    const m = arr.get(i);
    if (!m) continue;
    const id = m.get("id");
    const file = m.get("file");
    const body = m.get("body");
    if (typeof id !== "string" || typeof file !== "string" || typeof body !== "string") continue;

    const rawReplies = m.get("replies");
    const replies: ProzenCommentReply[] =
      rawReplies instanceof Y.Array
        ? rawReplies.toArray()
        : Array.isArray(rawReplies)
          ? (rawReplies as ProzenCommentReply[])
          : [];

    const rawAuthor = m.get("author") as ProzenUserIdentity | undefined;
    out.push({
      id,
      file,
      startRel: Array.isArray(m.get("startRel")) ? (m.get("startRel") as number[]) : [],
      endRel: Array.isArray(m.get("endRel")) ? (m.get("endRel") as number[]) : [],
      exactQuote: typeof m.get("exactQuote") === "string" ? (m.get("exactQuote") as string) : "",
      author: rawAuthor ?? { name: "Unknown", color: "#64748b" },
      createdAt: typeof m.get("createdAt") === "string" ? (m.get("createdAt") as string) : "",
      body,
      resolved: Boolean(m.get("resolved")),
      replies,
    });
  }
  return out;
}

/**
 * Resolve an anchored comment's sticky relative positions back to current offsets and 1-based line range.
 * When the originally quoted characters have been deleted (causing inward-sticky anchors to
 * meet or cross if new text was inserted), collapses to a single zero-width point at the
 * original location (`collapsed: true`) instead of expanding across newly inserted text.
 */
export function resolveCommentRange(
  doc: Y.Doc,
  comment: ProzenCommentAnchor,
): { offsets: OffsetRange; lines: LineRange; collapsed: boolean } | null {
  const yText = getFilesMap(doc).get(comment.file);
  if (!yText) return null;
  const startRel = arrayToRelPos(comment.startRel);
  const endRel = arrayToRelPos(comment.endRel);
  if (!startRel || !endRel) return null;

  const startAbs = Y.createAbsolutePositionFromRelativePosition(startRel, doc);
  const endAbs = Y.createAbsolutePositionFromRelativePosition(endRel, doc);
  if (!startAbs || !endAbs) return null;
  if (startAbs.type !== yText || endAbs.type !== yText) return null;

  const len = yText.length;
  const rawStart = Math.max(0, Math.min(len, startAbs.index));
  const rawEnd = Math.max(0, Math.min(len, endAbs.index));

  if (rawEnd <= rawStart) {
    // Original quoted text was deleted (and possibly replaced by new text between rawEnd and rawStart).
    // Pin to the single location `rawEnd` rather than highlighting or expanding over new text.
    const pinOffset = rawEnd;
    return {
      offsets: { startOffset: pinOffset, endOffset: pinOffset },
      lines: offsetsToLineRange(yText.toString(), pinOffset, pinOffset),
      collapsed: true,
    };
  }

  return {
    offsets: { startOffset: rawStart, endOffset: rawEnd },
    lines: offsetsToLineRange(yText.toString(), rawStart, rawEnd),
    collapsed: false,
  };
}
