import { normalizeLineEndings } from "./scanner.ts";

export interface LineDiffOp {
  type: "equal" | "insert" | "delete";
  line: string;
}

export interface FileDiffStats {
  added: number;
  removed: number;
  changed: boolean;
}

export interface ThreeWayMergeResult {
  merged: string;
  hasConflicts: boolean;
  conflictCount: number;
}

function splitLines(text: string): string[] {
  const norm = normalizeLineEndings(text);
  if (norm === "") return [];
  return norm.split("\n");
}

/**
 * Compute shortest line-level edit script (Myers O((N+M)D) on trimmed middle slice).
 */
export function computeLineDiffOps(oldText: string, newText: string): LineDiffOp[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);

  // Trim shared prefix
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix++;
  }

  // Trim shared suffix
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  const ops: LineDiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "equal", line: a[i]! });
  }

  if (aMid.length === 0) {
    for (const line of bMid) ops.push({ type: "insert", line });
  } else if (bMid.length === 0) {
    for (const line of aMid) ops.push({ type: "delete", line });
  } else {
    const midOps = myersLineDiff(aMid, bMid);
    ops.push(...midOps);
  }

  for (let i = a.length - suffix; i < a.length; i++) {
    ops.push({ type: "equal", line: a[i]! });
  }

  return ops;
}

function myersLineDiff(a: string[], b: string[]): LineDiffOp[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  // Guard huge worst-case files (e.g. completely replaced 10k-line file) with clean fallback
  if (max > 8000) {
    return [
      ...a.map((line): LineDiffOp => ({ type: "delete", line })),
      ...b.map((line): LineDiffOp => ({ type: "insert", line })),
    ];
  }

  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        return backtrackMyers(trace, a, b, d, offset);
      }
    }
  }
  return [];
}

function backtrackMyers(
  trace: Int32Array[],
  a: string[],
  b: string[],
  dMax: number,
  offset: number,
): LineDiffOp[] {
  const rev: LineDiffOp[] = [];
  let x = a.length;
  let y = b.length;

  for (let d = dMax; d > 0; d--) {
    const v = trace[d]!;
    const k = x - y;
    const prevK =
      k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
        ? k + 1
        : k - 1;
    const prevX = v[offset + prevK]!;
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      rev.push({ type: "equal", line: a[x - 1]! });
      x--;
      y--;
    }

    if (x === prevX) {
      rev.push({ type: "insert", line: b[y - 1]! });
      y--;
    } else {
      rev.push({ type: "delete", line: a[x - 1]! });
      x--;
    }
  }

  while (x > 0 && y > 0) {
    rev.push({ type: "equal", line: a[x - 1]! });
    x--;
    y--;
  }

  rev.reverse();
  return rev;
}

export function computeFileDiffStats(oldText: string, newText: string): FileDiffStats {
  if (normalizeLineEndings(oldText) === normalizeLineEndings(newText)) {
    return { added: 0, removed: 0, changed: false };
  }
  const ops = computeLineDiffOps(oldText, newText);
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === "insert") added++;
    else if (op.type === "delete") removed++;
  }
  return { added, removed, changed: added > 0 || removed > 0 };
}

/**
 * Produce a standard unified diff string (`--- a/file`, `+++ b/file`, `@@ ... @@`).
 * Returns an empty string when files are identical.
 */
export function computeUnifiedDiff(
  oldText: string,
  newText: string,
  filePath: string,
  contextLines = 3,
): string {
  if (normalizeLineEndings(oldText) === normalizeLineEndings(newText)) {
    return "";
  }
  const ops = computeLineDiffOps(oldText, newText);

  // Locate indices of changed ops
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== "equal") changedIndices.push(i);
  }
  if (changedIndices.length === 0) return "";

  // Group into hunks with `contextLines` of surrounding context
  const hunks: Array<{ start: number; end: number }> = [];
  let hunkStart = Math.max(0, changedIndices[0]! - contextLines);
  let hunkEnd = Math.min(ops.length - 1, changedIndices[0]! + contextLines);

  for (let c = 1; c < changedIndices.length; c++) {
    const idx = changedIndices[c]!;
    if (idx - contextLines <= hunkEnd + 1) {
      hunkEnd = Math.min(ops.length - 1, idx + contextLines);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
      hunkStart = Math.max(0, idx - contextLines);
      hunkEnd = Math.min(ops.length - 1, idx + contextLines);
    }
  }
  hunks.push({ start: hunkStart, end: hunkEnd });

  // Precompute 1-based line numbers before each op
  const oldLineBefore = new Int32Array(ops.length + 1);
  const newLineBefore = new Int32Array(ops.length + 1);
  let ol = 1;
  let nl = 1;
  for (let i = 0; i < ops.length; i++) {
    oldLineBefore[i] = ol;
    newLineBefore[i] = nl;
    const t = ops[i]!.type;
    if (t === "equal") {
      ol++;
      nl++;
    } else if (t === "delete") {
      ol++;
    } else {
      nl++;
    }
  }
  oldLineBefore[ops.length] = ol;
  newLineBefore[ops.length] = nl;

  const out: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];
  for (const h of hunks) {
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = h.start; i <= h.end; i++) {
      const op = ops[i]!;
      if (op.type === "equal") {
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.type === "delete") {
        oldCount++;
        body.push(`-${op.line}`);
      } else {
        newCount++;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? Math.max(0, oldLineBefore[h.start]! - 1) : oldLineBefore[h.start]!;
    const newStart = newCount === 0 ? Math.max(0, newLineBefore[h.start]! - 1) : newLineBefore[h.start]!;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return out.join("\n");
}

interface BaseChangeSpan {
  /** 0-based inclusive start line index in base */
  baseStart: number;
  /** 0-based exclusive end line index in base */
  baseEnd: number;
  /** Replacement lines */
  lines: string[];
}

function extractBaseChangeSpans(baseText: string, sideText: string): BaseChangeSpan[] {
  const ops = computeLineDiffOps(baseText, sideText);
  const spans: BaseChangeSpan[] = [];
  let baseIdx = 0;
  let i = 0;

  while (i < ops.length) {
    if (ops[i]!.type === "equal") {
      baseIdx++;
      i++;
      continue;
    }
    const baseStart = baseIdx;
    const replacement: string[] = [];
    while (i < ops.length && ops[i]!.type !== "equal") {
      if (ops[i]!.type === "delete") {
        baseIdx++;
      } else {
        replacement.push(ops[i]!.line);
      }
      i++;
    }
    spans.push({ baseStart, baseEnd: baseIdx, lines: replacement });
  }

  return spans;
}

function spansEqual(a: BaseChangeSpan, b: BaseChangeSpan): boolean {
  if (a.baseStart !== b.baseStart || a.baseEnd !== b.baseEnd) return false;
  if (a.lines.length !== b.lines.length) return false;
  for (let i = 0; i < a.lines.length; i++) {
    if (a.lines[i] !== b.lines[i]) return false;
  }
  return true;
}

function spansOverlap(a: BaseChangeSpan, b: BaseChangeSpan): boolean {
  // Two pure insertions at the exact same base offset overlap
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
    return a.baseStart === b.baseStart;
  }
  if (a.baseStart === a.baseEnd) {
    return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  }
  if (b.baseStart === b.baseEnd) {
    return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  }
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

/**
 * Line-level 3-way merge (`base`, `local`, `remote`) for safely combining remote
 * collaborator edits with concurrent local edits during `prozen pull`.
 *
 * Non-overlapping changes merge automatically; identical changes deduplicate cleanly;
 * true overlapping edits emit standard conflict markers and set `hasConflicts = true`.
 */
export function threeWayMergeText(
  baseText: string,
  localText: string,
  remoteText: string,
  labels: { local?: string; remote?: string } = {},
): ThreeWayMergeResult {
  const normBase = normalizeLineEndings(baseText);
  const normLocal = normalizeLineEndings(localText);
  const normRemote = normalizeLineEndings(remoteText);

  if (normLocal === normRemote) {
    return { merged: normLocal, hasConflicts: false, conflictCount: 0 };
  }
  if (normLocal === normBase) {
    return { merged: normRemote, hasConflicts: false, conflictCount: 0 };
  }
  if (normRemote === normBase) {
    return { merged: normLocal, hasConflicts: false, conflictCount: 0 };
  }

  const baseLines = splitLines(normBase);
  const localSpans = extractBaseChangeSpans(normBase, normLocal);
  const remoteSpans = extractBaseChangeSpans(normBase, normRemote);

  const localLabel = labels.local ?? "local";
  const remoteLabel = labels.remote ?? "remote";

  const out: string[] = [];
  let basePos = 0;
  let li = 0;
  let ri = 0;
  let conflictCount = 0;

  while (li < localSpans.length || ri < remoteSpans.length) {
    const lSpan = localSpans[li];
    const rSpan = remoteSpans[ri];

    if (lSpan && (!rSpan || (lSpan.baseEnd <= rSpan.baseStart && !spansOverlap(lSpan, rSpan)))) {
      while (basePos < lSpan.baseStart) out.push(baseLines[basePos++]!);
      out.push(...lSpan.lines);
      basePos = lSpan.baseEnd;
      li++;
      continue;
    }

    if (rSpan && (!lSpan || (rSpan.baseEnd <= lSpan.baseStart && !spansOverlap(lSpan, rSpan)))) {
      while (basePos < rSpan.baseStart) out.push(baseLines[basePos++]!);
      out.push(...rSpan.lines);
      basePos = rSpan.baseEnd;
      ri++;
      continue;
    }

    // Both exist and overlap: check if identical
    if (lSpan && rSpan && spansEqual(lSpan, rSpan)) {
      while (basePos < lSpan.baseStart) out.push(baseLines[basePos++]!);
      out.push(...lSpan.lines);
      basePos = lSpan.baseEnd;
      li++;
      ri++;
      continue;
    }

    // Collect maximal overlapping conflict cluster across both sides
    let clusterStart = Math.min(lSpan!.baseStart, rSpan!.baseStart);
    let clusterEnd = Math.max(lSpan!.baseEnd, rSpan!.baseEnd);
    const lCluster: BaseChangeSpan[] = [];
    const rCluster: BaseChangeSpan[] = [];

    let grew = true;
    while (grew) {
      grew = false;
      while (li < localSpans.length && localSpans[li]!.baseStart <= clusterEnd) {
        const s = localSpans[li++]!;
        lCluster.push(s);
        if (s.baseStart < clusterStart) clusterStart = s.baseStart;
        if (s.baseEnd > clusterEnd) {
          clusterEnd = s.baseEnd;
          grew = true;
        }
      }
      while (ri < remoteSpans.length && remoteSpans[ri]!.baseStart <= clusterEnd) {
        const s = remoteSpans[ri++]!;
        rCluster.push(s);
        if (s.baseStart < clusterStart) clusterStart = s.baseStart;
        if (s.baseEnd > clusterEnd) {
          clusterEnd = s.baseEnd;
          grew = true;
        }
      }
    }

    while (basePos < clusterStart) out.push(baseLines[basePos++]!);

    const renderClusterSide = (spans: BaseChangeSpan[]): string[] => {
      const sideLines: string[] = [];
      let p = clusterStart;
      for (const s of spans) {
        while (p < s.baseStart) sideLines.push(baseLines[p++]!);
        sideLines.push(...s.lines);
        p = s.baseEnd;
      }
      while (p < clusterEnd) sideLines.push(baseLines[p++]!);
      return sideLines;
    };

    const localChunk = renderClusterSide(lCluster);
    const remoteChunk = renderClusterSide(rCluster);

    if (
      localChunk.length === remoteChunk.length &&
      localChunk.every((line, idx) => line === remoteChunk[idx])
    ) {
      out.push(...localChunk);
    } else {
      conflictCount++;
      out.push(`<<<<<<< ${localLabel}`);
      out.push(...localChunk);
      out.push("=======");
      out.push(...remoteChunk);
      out.push(`>>>>>>> ${remoteLabel}`);
    }

    basePos = clusterEnd;
  }

  while (basePos < baseLines.length) {
    out.push(baseLines[basePos++]!);
  }

  return {
    merged: out.join("\n"),
    hasConflicts: conflictCount > 0,
    conflictCount,
  };
}
