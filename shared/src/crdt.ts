import diff from "fast-diff";
import * as encoding from "lib0/encoding";
import * as decoding from "lib0/decoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { CRDT_MSG_AWARENESS, CRDT_MSG_SYNC } from "./protocol.ts";
import { normalizeLineEndings, scanQuartoDocument, splitByIncludes } from "./scanner.ts";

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
 * Verify that an edit did not modify YAML frontmatter, top-level `{{< include >}}` directives,
 * or executable code cells (```` ```{julia} ````, ```` ```{r} ````, etc.).
 *
 * Ready for future multi-user `--share` / guest prose-only enforcement.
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

  return { ok: true };
}
