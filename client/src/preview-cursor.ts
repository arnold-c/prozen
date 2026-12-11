import { MARKERS, parseInlineExecutable } from "@prozen/shared";

export interface EditorCursorSnapshot {
  file: string;
  sliceText: string;
  startLine: number;
  endLine: number;
  isEmpty: boolean;
  anchor: number;
  head: number;
}

export interface PreviewCursorPlacement {
  /** Text node (offset = character index) or Element (offset = childNodes index) */
  node: Node;
  offset: number;
}

export interface PreviewCursorOptions {
  color?: string;
  allowBareR?: boolean;
}

type AtomKind = "math" | "inline-code" | "citation" | "xref" | "footnote" | "image";

interface MdChunkedStream {
  /** Text chunks interleaved around atoms: always `atoms.length + 1` entries */
  textChunks: string[];
  atoms: AtomKind[];
  cursor:
    | { kind: "text"; chunkIdx: number; offset: number }
    | { kind: "atom"; atomIdx: number; side: "before" | "after" };
}

interface DomCharPos {
  char: string;
  node: Text | null;
  offset: number;
  /** Optional fallback element/offset for virtual separators between sibling blocks */
  fallbackEl?: Element;
  fallbackOffset?: number;
}

interface DomChunkedStream {
  /** Character positions interleaved around atoms: always `atoms.length + 1` entries */
  textChunks: DomCharPos[][];
  atoms: Array<{ kind: AtomKind; el: Element }>;
}

const IGNORED_DOM_SELECTOR =
  ".header-section-number, .anchorjs-link, .prozen-peer-badge, .prozen-preview-cursor, script, style, noscript";

const BLOCK_TAGS = new Set([
  "P",
  "LI",
  "TR",
  "TD",
  "TH",
  "BLOCKQUOTE",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "DIV",
  "DT",
  "DD",
  "CAPTION",
  "FIGCAPTION",
]);

const NON_FLOW_CONTAINERS = new Set(["TABLE", "THEAD", "TBODY", "TFOOT", "TR", "UL", "OL", "DL"]);

function classifyDomAtom(el: Element): AtomKind | null {
  const tag = el.tagName;
  if (tag === "IMG") return "image";
  const cls = el.classList;
  if (cls.contains("katex-display") || cls.contains("katex") || cls.contains("math")) {
    return "math";
  }
  if (cls.contains(MARKERS.inlineClass) || cls.contains("prozen-unsynced-inline")) {
    return "inline-code";
  }
  if (cls.contains("citation") || el.getAttribute("role") === "doc-biblioref") {
    return "citation";
  }
  if (cls.contains("quarto-xref") || cls.contains("prozen-unsynced-xref")) {
    return "xref";
  }
  if (cls.contains("footnote-ref")) {
    return "footnote";
  }
  return null;
}

function isIgnoredDomElement(el: Element): boolean {
  return typeof el.matches === "function" && el.matches(IGNORED_DOM_SELECTOR);
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

function findClosingBracket(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      i++;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (src[i + ticks] === "`") ticks++;
      const closeTicks = src.indexOf("`".repeat(ticks), i + ticks);
      if (closeTicks !== -1) {
        i = closeTicks + ticks - 1;
        continue;
      }
    }
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findClosingParen(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    } else if (ch === "\n") {
      return -1;
    }
  }
  return -1;
}

function findClosingBrace(src: string, openIdx: number): number {
  for (let i = openIdx + 1; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      i++;
      continue;
    }
    if (ch === "}") return i;
    if (ch === "\n") return -1;
  }
  return -1;
}

/**
 * Parse a Markdown block and a cursor offset within it into visible text chunks interleaved
 * with opaque atoms (math, inline executable code, citations, xrefs, footnotes, images),
 * recording the exact cursor position in that visible stream.
 */
export function parseMarkdownCursorStream(
  md: string,
  rawCursorOffset: number,
  options?: { allowBareR?: boolean; isTable?: boolean },
): MdChunkedStream {
  const allowBareR = Boolean(options?.allowBareR);
  const isTable = Boolean(options?.isTable);
  const cursorOffset = Math.max(0, Math.min(md.length, rawCursorOffset));

  const textChunks: string[] = [""];
  const atoms: AtomKind[] = [];
  let cursorCaptured: MdChunkedStream["cursor"] | null = null;
  let prevWasSpace = true;

  const currentChunkIdx = () => textChunks.length - 1;
  const currentChunkLen = () => textChunks[textChunks.length - 1]!.length;

  const captureHereIfReached = (srcPos: number) => {
    if (!cursorCaptured && cursorOffset <= srcPos) {
      cursorCaptured = {
        kind: "text",
        chunkIdx: currentChunkIdx(),
        offset: currentChunkLen(),
      };
    }
  };

  const emitChar = (ch: string, charSrcStart: number, charSrcEnd: number) => {
    captureHereIfReached(charSrcStart);
    textChunks[textChunks.length - 1] += ch;
    prevWasSpace = false;
    if (!cursorCaptured && cursorOffset <= charSrcEnd) {
      cursorCaptured = {
        kind: "text",
        chunkIdx: currentChunkIdx(),
        offset: currentChunkLen(),
      };
    }
  };

  const emitSpace = (wsStart: number, wsEnd: number) => {
    captureHereIfReached(wsStart);
    if (!prevWasSpace) {
      textChunks[textChunks.length - 1] += " ";
      prevWasSpace = true;
    }
    if (!cursorCaptured && cursorOffset <= wsEnd) {
      cursorCaptured = {
        kind: "text",
        chunkIdx: currentChunkIdx(),
        offset: currentChunkLen(),
      };
    }
  };

  const emitAtom = (kind: AtomKind, atomStart: number, atomEnd: number) => {
    if (!cursorCaptured && cursorOffset <= atomStart) {
      cursorCaptured = {
        kind: "atom",
        atomIdx: atoms.length,
        side: "before",
      };
    } else if (!cursorCaptured && cursorOffset < atomEnd) {
      const midpoint = atomStart + (atomEnd - atomStart) / 2;
      cursorCaptured = {
        kind: "atom",
        atomIdx: atoms.length,
        side: cursorOffset <= midpoint ? "before" : "after",
      };
    }
    atoms.push(kind);
    textChunks.push("");
    prevWasSpace = false;
    if (!cursorCaptured && cursorOffset <= atomEnd) {
      cursorCaptured = {
        kind: "atom",
        atomIdx: atoms.length - 1,
        side: "after",
      };
    }
  };

  const scanRange = (start: number, end: number, lineStartsEnabled: boolean) => {
    let i = start;
    let atLineStart = lineStartsEnabled;
    let isHeadingOrCaptionLine = false;

    while (i < end) {
      if (atLineStart) {
        atLineStart = false;
        isHeadingOrCaptionLine = false;

        // Check full line to detect table delimiter rows (`|---|---|`)
        const nlIdx = md.indexOf("\n", i);
        const lineEnd = nlIdx === -1 || nlIdx > end ? end : nlIdx;
        const lineStr = md.slice(i, lineEnd);

        if (isTable && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lineStr) && lineStr.includes("-")) {
          captureHereIfReached(i);
          i = lineEnd < end ? lineEnd + 1 : lineEnd;
          atLineStart = true;
          continue;
        }

        // Strip leading indentation
        while (i < lineEnd && (md[i] === " " || md[i] === "\t")) {
          i++;
        }

        // Strip Pandoc table caption prefix `: `
        if (isTable && md[i] === ":" && (md[i + 1] === " " || md[i + 1] === "\t")) {
          i++;
          while (i < lineEnd && (md[i] === " " || md[i] === "\t")) i++;
          isHeadingOrCaptionLine = true;
        }

        // Strip blockquote prefixes (`> `)
        while (i < lineEnd && md[i] === ">") {
          i++;
          if (i < lineEnd && (md[i] === " " || md[i] === "\t")) i++;
          while (i < lineEnd && (md[i] === " " || md[i] === "\t")) i++;
        }

        // Strip ATX heading prefix (`### `)
        const headingMatch = md.slice(i, lineEnd).match(/^#{1,6}(?:[ \t]+|$)/);
        if (headingMatch) {
          i += headingMatch[0].length;
          isHeadingOrCaptionLine = true;
        } else {
          // Strip unordered / ordered list marker & optional task checkbox
          const listMatch = md
            .slice(i, lineEnd)
            .match(/^(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/);
          if (listMatch) {
            i += listMatch[0].length;
          } else {
            // Strip footnote definition prefix `[^id]: `
            const fnDefMatch = md.slice(i, lineEnd).match(/^\[\^[^\]]+\]:[ \t]*/);
            if (fnDefMatch) {
              i += fnDefMatch[0].length;
            }
          }
        }

        // Leading pipe on table rows
        if (isTable && i < lineEnd && md[i] === "|") {
          i++;
          while (i < lineEnd && (md[i] === " " || md[i] === "\t")) i++;
        }

        captureHereIfReached(i);
        if (i >= end) break;
      }

      const ch = md[i]!;

      // Newline -> space separator and reset line-start state
      if (ch === "\n" || ch === "\r") {
        const wsStart = i;
        while (i < end && (md[i] === "\n" || md[i] === "\r" || md[i] === " " || md[i] === "\t")) {
          if (md[i] === "\n") {
            i++;
            atLineStart = lineStartsEnabled;
            break;
          }
          i++;
        }
        emitSpace(wsStart, i);
        continue;
      }

      // Trailing Pandoc attribute block on headings/captions: ` {#sec-foo .class}`
      if (isHeadingOrCaptionLine && (ch === " " || ch === "\t" || ch === "{")) {
        const nlIdx = md.indexOf("\n", i);
        const lineEnd = nlIdx === -1 || nlIdx > end ? end : nlIdx;
        const rest = md.slice(i, lineEnd);
        if (/^[ \t]*\{[^}\n]*\}[ \t]*$/.test(rest) || /^[ \t]+#+[ \t]*$/.test(rest)) {
          captureHereIfReached(i);
          i = lineEnd;
          continue;
        }
      }

      // Table pipe separator
      if (isTable && ch === "|") {
        const pipeStart = i;
        i++;
        while (i < end && (md[i] === " " || md[i] === "\t")) i++;
        emitSpace(pipeStart, i);
        continue;
      }

      // Horizontal whitespace run
      if (ch === " " || ch === "\t") {
        const wsStart = i;
        while (i < end && (md[i] === " " || md[i] === "\t")) i++;
        // If this whitespace is immediately followed by end-of-line in a table before `|`, let pipe handle it
        emitSpace(wsStart, i);
        continue;
      }

      // Backslash escape (`\*`, `\_`, `\$`, etc.)
      if (ch === "\\" && i + 1 < end && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(md[i + 1]!)) {
        captureHereIfReached(i);
        const escapedChar = md[i + 1]!;
        emitChar(escapedChar, i + 1, i + 2);
        i += 2;
        continue;
      }

      // Display math `$$...$$`
      if (ch === "$" && md[i + 1] === "$") {
        const closeIdx = md.indexOf("$$", i + 2);
        if (closeIdx !== -1 && closeIdx + 2 <= end) {
          emitAtom("math", i, closeIdx + 2);
          i = closeIdx + 2;
          continue;
        }
      }

      // Inline math `$...$`
      if (ch === "$" && md[i + 1] !== "$" && md[i + 1] !== " " && md[i + 1] !== "\t" && md[i + 1] !== "\n") {
        let j = i + 1;
        let closeIdx = -1;
        while (j < end) {
          if (md[j] === "\\" && j + 1 < end) {
            j += 2;
            continue;
          }
          if (md[j] === "\n") break;
          if (md[j] === "$" && md[j - 1] !== " " && md[j - 1] !== "\t") {
            const after = md[j + 1];
            if (!after || !/[0-9]/.test(after)) {
              closeIdx = j;
              break;
            }
          }
          j++;
        }
        if (closeIdx !== -1) {
          emitAtom("math", i, closeIdx + 1);
          i = closeIdx + 1;
          continue;
        }
      }

      // Inline code `` `...` `` (and executable inline code `` `{lang} ...` ``)
      if (ch === "`") {
        let ticks = 1;
        while (i + ticks < end && md[i + ticks] === "`") ticks++;
        const delim = "`".repeat(ticks);
        const closeIdx = md.indexOf(delim, i + ticks);
        if (closeIdx !== -1 && closeIdx + ticks <= end) {
          let innerStart = i + ticks;
          let innerEnd = closeIdx;
          const rawInner = md.slice(innerStart, innerEnd);
          const isExec =
            ticks === 1 && parseInlineExecutable(rawInner, { allowBareR }) !== null;
          if (isExec) {
            emitAtom("inline-code", i, closeIdx + ticks);
          } else {
            // CommonMark strips one matching leading+trailing space inside code spans
            if (
              rawInner.length >= 2 &&
              rawInner.startsWith(" ") &&
              rawInner.endsWith(" ") &&
              rawInner.trim().length > 0
            ) {
              innerStart++;
              innerEnd--;
            }
            captureHereIfReached(i);
            for (let k = innerStart; k < innerEnd; k++) {
              const c = md[k]!;
              if (c === "\n" || c === "\r") {
                emitSpace(k, k + 1);
              } else {
                emitChar(c, k, k + 1);
              }
            }
            captureHereIfReached(closeIdx + ticks);
          }
          i = closeIdx + ticks;
          continue;
        }
      }

      // Image `![alt](url)`
      if (ch === "!" && md[i + 1] === "[") {
        const closeBracket = findClosingBracket(md, i + 1);
        if (closeBracket !== -1 && closeBracket < end && md[closeBracket + 1] === "(") {
          const closeParen = findClosingParen(md, closeBracket + 1);
          if (closeParen !== -1 && closeParen < end) {
            emitAtom("image", i, closeParen + 1);
            i = closeParen + 1;
            continue;
          }
        }
      }

      // Footnote reference `[^id]`
      if (ch === "[" && md[i + 1] === "^") {
        const fnMatch = md.slice(i, end).match(/^\[\^[^\s\]]+\]/);
        if (fnMatch) {
          emitAtom("footnote", i, i + fnMatch[0].length);
          i += fnMatch[0].length;
          continue;
        }
      }

      // Bracketed citation `[@key]` / `[-@key, p. 12]`
      if (ch === "[") {
        const citeMatch = md
          .slice(i, end)
          .match(/^\[[^\]]*?-?@[a-zA-Z0-9_][a-zA-Z0-9_:.#$%&+?<>~/-]*[^\]]*\]/);
        if (citeMatch) {
          const nextAfter = md[i + citeMatch[0].length];
          if (nextAfter !== "(" && nextAfter !== "[") {
            emitAtom("citation", i, i + citeMatch[0].length);
            i += citeMatch[0].length;
            continue;
          }
        }

        // Link `[label](url)`, reference link `[label][ref]`, or Pandoc span `[text]{.attrs}`
        const closeBracket = findClosingBracket(md, i);
        if (closeBracket !== -1 && closeBracket < end) {
          const after = md[closeBracket + 1];
          if (after === "(") {
            const closeParen = findClosingParen(md, closeBracket + 1);
            if (closeParen !== -1 && closeParen < end) {
              captureHereIfReached(i);
              scanRange(i + 1, closeBracket, false);
              captureHereIfReached(closeParen + 1);
              i = closeParen + 1;
              continue;
            }
          } else if (after === "[") {
            const closeRef = findClosingBracket(md, closeBracket + 1);
            if (closeRef !== -1 && closeRef < end) {
              captureHereIfReached(i);
              scanRange(i + 1, closeBracket, false);
              captureHereIfReached(closeRef + 1);
              i = closeRef + 1;
              continue;
            }
          } else if (after === "{") {
            const closeBrace = findClosingBrace(md, closeBracket + 1);
            if (closeBrace !== -1 && closeBrace < end) {
              captureHereIfReached(i);
              scanRange(i + 1, closeBracket, false);
              captureHereIfReached(closeBrace + 1);
              i = closeBrace + 1;
              continue;
            }
          }
        }
      }

      // Bare cross-reference `@fig-...`, `@tbl-...`, `@eq-...`, `@sec-...`, etc.
      if (
        (ch === "@" || (ch === "-" && md[i + 1] === "@")) &&
        (i === start || /[\s(\[{;,]/.test(md[i - 1]!))
      ) {
        const xrefMatch = md
          .slice(i, end)
          .match(/^-?@(?:fig|tbl|eq|sec|lst|thm|lem|cor|prp|cnj|def|exm|exr)-[a-zA-Z0-9_-]+/);
        if (xrefMatch) {
          emitAtom("xref", i, i + xrefMatch[0].length);
          i += xrefMatch[0].length;
          continue;
        }
      }

      // Inline HTML tags `<...>`
      if (ch === "<") {
        const htmlMatch = md.slice(i, end).match(/^<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>\n]*)?\/?>/);
        if (htmlMatch) {
          const tag = htmlMatch[0];
          if (/^<br\b/i.test(tag)) {
            emitSpace(i, i + tag.length);
          } else {
            captureHereIfReached(i);
          }
          i += tag.length;
          continue;
        }
      }

      // Formatting delimiters: `*`, `**`, `***` (unless surrounded by spaces like `2 * 3`)
      if (ch === "*") {
        let run = 1;
        while (i + run < end && md[i + run] === "*" && run < 3) run++;
        const prevCh = i > start ? md[i - 1] : undefined;
        const nextCh = i + run < end ? md[i + run] : undefined;
        const isolatedOp =
          run === 1 && (prevCh === " " || prevCh === "\t") && (nextCh === " " || nextCh === "\t");
        if (!isolatedOp) {
          captureHereIfReached(i);
          i += run;
          continue;
        }
      }

      // Formatting delimiters: `_`, `__`, `___` (keep intraword underscores like `foo_bar`)
      if (ch === "_") {
        let run = 1;
        while (i + run < end && md[i + run] === "_" && run < 3) run++;
        const prevCh = i > start ? md[i - 1] : undefined;
        const nextCh = i + run < end ? md[i + run] : undefined;
        const intraword = isAsciiWordChar(prevCh) && isAsciiWordChar(nextCh);
        const isolated =
          run === 1 && (prevCh === " " || prevCh === "\t") && (nextCh === " " || nextCh === "\t");
        if (!intraword && !isolated) {
          captureHereIfReached(i);
          i += run;
          continue;
        }
      }

      // Strikethrough delimiter `~~`
      if (ch === "~" && md[i + 1] === "~") {
        captureHereIfReached(i);
        i += 2;
        continue;
      }

      // Normal visible character
      emitChar(ch, i, i + 1);
      i++;
    }
  };

  scanRange(0, md.length, true);

  // Trim trailing normalized space in the final chunk (HTML strips trailing whitespace)
  const lastIdx = textChunks.length - 1;
  if (atoms.length === 0 && textChunks[lastIdx]!.endsWith(" ")) {
    textChunks[lastIdx] = textChunks[lastIdx]!.trimEnd();
  }

  const cursor: MdChunkedStream["cursor"] = cursorCaptured ?? {
    kind: "text",
    chunkIdx: lastIdx,
    offset: textChunks[lastIdx]!.length,
  };

  if (cursor.kind === "text") {
    cursor.offset = Math.max(0, Math.min(textChunks[cursor.chunkIdx]!.length, cursor.offset));
  }

  return { textChunks, atoms, cursor };
}

/**
 * Walk a rendered preview block DOM element into visible character positions interleaved
 * with opaque atoms (KaTeX, inline exec, citation, xref, footnote, image).
 */
function walkDomCursorStream(rootEl: Element): DomChunkedStream {
  const textChunks: DomCharPos[][] = [[]];
  const atoms: Array<{ kind: AtomKind; el: Element }> = [];
  let prevWasSpace = true;

  const pushSpaceSep = (fallbackEl: Element, fallbackOffset: number) => {
    if (prevWasSpace) return;
    textChunks[textChunks.length - 1]!.push({
      char: " ",
      node: null,
      offset: 0,
      fallbackEl,
      fallbackOffset,
    });
    prevWasSpace = true;
  };

  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const textNode = node as Text;
      const value = textNode.data;
      const chunk = textChunks[textChunks.length - 1]!;
      for (let i = 0; i < value.length; i++) {
        const ch = value[i]!;
        if (/\s/.test(ch)) {
          if (!prevWasSpace) {
            chunk.push({ char: " ", node: textNode, offset: i });
            prevWasSpace = true;
          }
        } else {
          chunk.push({ char: ch, node: textNode, offset: i });
          prevWasSpace = false;
        }
      }
      return;
    }

    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (isIgnoredDomElement(el)) return;

    if (el !== rootEl) {
      const atomKind = classifyDomAtom(el);
      if (atomKind) {
        atoms.push({ kind: atomKind, el });
        textChunks.push([]);
        prevWasSpace = false;
        return;
      }
    }

    if (el.tagName === "BR") {
      if (el.parentElement) {
        const idx = Array.prototype.indexOf.call(el.parentElement.childNodes, el);
        pushSpaceSep(el.parentElement, idx + 1);
      }
      return;
    }

    const isBlockChild = el !== rootEl && BLOCK_TAGS.has(el.tagName);
    if (isBlockChild) {
      pushSpaceSep(el, 0);
    }

    for (let i = 0; i < el.childNodes.length; i++) {
      walk(el.childNodes[i]!);
    }

    if (isBlockChild) {
      pushSpaceSep(el, el.childNodes.length);
    }
  };

  walk(rootEl);

  // Trim trailing virtual space on the last chunk if present
  const lastChunk = textChunks[textChunks.length - 1]!;
  while (lastChunk.length > 0 && lastChunk[lastChunk.length - 1]!.char === " ") {
    lastChunk.pop();
  }

  return { textChunks, atoms };
}

function positionBeforeDomChar(pos: DomCharPos): PreviewCursorPlacement | null {
  if (pos.node) {
    return { node: pos.node, offset: pos.offset };
  }
  if (pos.fallbackEl && !NON_FLOW_CONTAINERS.has(pos.fallbackEl.tagName)) {
    return { node: pos.fallbackEl, offset: pos.fallbackOffset ?? 0 };
  }
  return null;
}

function positionAfterDomChar(pos: DomCharPos): PreviewCursorPlacement | null {
  if (pos.node) {
    return { node: pos.node, offset: Math.min(pos.node.data.length, pos.offset + 1) };
  }
  if (pos.fallbackEl && !NON_FLOW_CONTAINERS.has(pos.fallbackEl.tagName)) {
    return { node: pos.fallbackEl, offset: pos.fallbackOffset ?? pos.fallbackEl.childNodes.length };
  }
  return null;
}

function findNearestPlacementInPositions(
  positions: DomCharPos[],
  domIdx: number,
): PreviewCursorPlacement | null {
  if (positions.length === 0) return null;

  if (domIdx >= positions.length) {
    for (let i = positions.length - 1; i >= 0; i--) {
      const p = positionAfterDomChar(positions[i]!);
      if (p) return p;
    }
    return null;
  }

  const clamped = Math.max(0, domIdx);
  // Prefer the exact position, then scan forward for a concrete text node, then backward
  const exact = positionBeforeDomChar(positions[clamped]!);
  if (exact) return exact;

  for (let i = clamped + 1; i < positions.length; i++) {
    const p = positionBeforeDomChar(positions[i]!);
    if (p) return p;
  }
  for (let i = clamped - 1; i >= 0; i--) {
    const p = positionAfterDomChar(positions[i]!);
    if (p) return p;
  }
  return null;
}

function mapTextOffsetToDomIndex(mdText: string, mdOffset: number, domText: string): number {
  if (domText.length === 0) return 0;
  if (mdOffset <= 0) return 0;
  if (mdOffset >= mdText.length) return domText.length;
  if (mdText === domText) return mdOffset;

  // 1. Common prefix & suffix match
  let prefixLen = 0;
  const minLen = Math.min(mdText.length, domText.length);
  while (prefixLen < minLen && mdText.charCodeAt(prefixLen) === domText.charCodeAt(prefixLen)) {
    prefixLen++;
  }
  if (mdOffset <= prefixLen) {
    return mdOffset;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    mdText.charCodeAt(mdText.length - 1 - suffixLen) ===
      domText.charCodeAt(domText.length - 1 - suffixLen)
  ) {
    suffixLen++;
  }
  if (mdOffset >= mdText.length - suffixLen) {
    return domText.length - (mdText.length - mdOffset);
  }

  // 2. Local anchor search around cursor within the differing middle window
  const est = Math.round((mdOffset / Math.max(1, mdText.length)) * domText.length);
  const searchStart = prefixLen;
  const searchEnd = domText.length - suffixLen;
  const middleDom = domText.slice(searchStart, searchEnd);

  for (const winLen of [8, 5, 3]) {
    if (mdOffset >= winLen) {
      const beforeAnchor = mdText.slice(mdOffset - winLen, mdOffset);
      if (beforeAnchor.trim().length >= 2) {
        let bestIdx = -1;
        let bestDist = Infinity;
        let from = 0;
        while (from <= middleDom.length) {
          const found = middleDom.indexOf(beforeAnchor, from);
          if (found === -1) break;
          const candidate = searchStart + found + winLen;
          const dist = Math.abs(candidate - est);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = candidate;
          }
          from = found + 1;
        }
        if (bestIdx !== -1) return bestIdx;
      }
    }

    if (mdOffset + winLen <= mdText.length) {
      const afterAnchor = mdText.slice(mdOffset, mdOffset + winLen);
      if (afterAnchor.trim().length >= 2) {
        let bestIdx = -1;
        let bestDist = Infinity;
        let from = 0;
        while (from <= middleDom.length) {
          const found = middleDom.indexOf(afterAnchor, from);
          if (found === -1) break;
          const candidate = searchStart + found;
          const dist = Math.abs(candidate - est);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = candidate;
          }
          from = found + 1;
        }
        if (bestIdx !== -1) return bestIdx;
      }
    }
  }

  // 3. Proportional fallback clamped within the differing middle window
  return Math.max(searchStart, Math.min(searchEnd, est));
}

function placementAroundElement(
  el: Element,
  side: "before" | "after",
): PreviewCursorPlacement | null {
  const parent = el.parentElement;
  if (!parent) return null;
  if (NON_FLOW_CONTAINERS.has(parent.tagName)) {
    return null;
  }
  const idx = Array.prototype.indexOf.call(parent.childNodes, el);
  if (idx === -1) return null;
  return {
    node: parent,
    offset: side === "before" ? idx : idx + 1,
  };
}

function findFirstLeafFlowElement(el: Element): Element {
  if (!NON_FLOW_CONTAINERS.has(el.tagName)) return el;
  const leaf = el.querySelector("li, td, th, p, dt, dd");
  return leaf ?? el;
}

function findLastLeafFlowElement(el: Element): Element {
  if (!NON_FLOW_CONTAINERS.has(el.tagName)) return el;
  const leaves = el.querySelectorAll("li, td, th, p, dt, dd");
  return leaves.length > 0 ? leaves[leaves.length - 1]! : el;
}

function resolveFencedCodePlacement(
  preEl: Element,
  blockMd: string,
  localCursor: number,
): PreviewCursorPlacement | null {
  const codeEl = preEl.querySelector("code") ?? preEl;
  // Strip opening fence line (```lang\n) and optional closing fence line (\n```)
  const firstNl = blockMd.indexOf("\n");
  let innerStart = firstNl === -1 ? blockMd.length : firstNl + 1;
  let innerEnd = blockMd.length;

  const trimmedEnd = blockMd.trimEnd();
  const lastNl = trimmedEnd.lastIndexOf("\n");
  if (lastNl >= innerStart) {
    const lastLine = trimmedEnd.slice(lastNl + 1).trim();
    if (/^(?:`{3,}|~{3,})$/.test(lastLine)) {
      innerEnd = lastNl + 1;
    }
  }

  const targetOffset = Math.max(0, Math.min(innerEnd - innerStart, localCursor - innerStart));

  // Walk text nodes inside <code> without collapsing whitespace
  const doc = preEl.ownerDocument;
  const walker = doc.createTreeWalker(codeEl, 4 /* SHOW_TEXT */);
  let consumed = 0;
  let lastText: Text | null = null;
  let cur = walker.nextNode() as Text | null;
  while (cur) {
    lastText = cur;
    const len = cur.data.length;
    if (targetOffset <= consumed + len) {
      return { node: cur, offset: targetOffset - consumed };
    }
    consumed += len;
    cur = walker.nextNode() as Text | null;
  }

  if (lastText) {
    return { node: lastText, offset: lastText.data.length };
  }
  return { node: codeEl, offset: 0 };
}

function resolvePlacementInBlock(
  targetEl: Element,
  blockMd: string,
  localCursor: number,
  options?: { allowBareR?: boolean },
): PreviewCursorPlacement | null {
  // 1. Fenced code block: exact character offset inside <code>
  if (targetEl.tagName === "PRE") {
    return resolveFencedCodePlacement(targetEl, blockMd, localCursor);
  }

  // 2. Display math block: snap before/after the math container
  if (
    targetEl.classList.contains("math") ||
    targetEl.classList.contains("katex-display") ||
    (targetEl.children.length === 1 && targetEl.firstElementChild?.classList.contains("katex-display"))
  ) {
    const side: "before" | "after" = localCursor <= blockMd.length / 2 ? "before" : "after";
    return {
      node: targetEl,
      offset: side === "before" ? 0 : targetEl.childNodes.length,
    };
  }

  const isTable = targetEl.tagName === "TABLE";
  const mdStream = parseMarkdownCursorStream(blockMd, localCursor, {
    allowBareR: options?.allowBareR,
    isTable,
  });
  const domStream = walkDomCursorStream(targetEl);

  // Fast & exact path: atom counts match between Markdown and rendered DOM
  if (mdStream.atoms.length === domStream.atoms.length) {
    if (mdStream.cursor.kind === "atom") {
      const atom = domStream.atoms[mdStream.cursor.atomIdx];
      if (atom) {
        const around = placementAroundElement(atom.el, mdStream.cursor.side);
        if (around) return around;
      }
    } else {
      const chunkIdx = mdStream.cursor.chunkIdx;
      const mdChunk = mdStream.textChunks[chunkIdx] ?? "";
      const domChunk = domStream.textChunks[chunkIdx] ?? [];

      if (domChunk.length > 0) {
        const domChunkText = domChunk.map((p) => p.char).join("");
        const domIdx = mapTextOffsetToDomIndex(mdChunk, mdStream.cursor.offset, domChunkText);
        const found = findNearestPlacementInPositions(domChunk, domIdx);
        if (found) return found;
      }

      // Empty text chunk adjacent to an atom: anchor cleanly to that neighboring atom
      if (chunkIdx > 0 && domStream.atoms[chunkIdx - 1]) {
        const afterPrev = placementAroundElement(domStream.atoms[chunkIdx - 1]!.el, "after");
        if (afterPrev) return afterPrev;
      }
      if (chunkIdx < domStream.atoms.length && domStream.atoms[chunkIdx]) {
        const beforeNext = placementAroundElement(domStream.atoms[chunkIdx]!.el, "before");
        if (beforeNext) return beforeNext;
      }
    }
  }

  // Fallback path (e.g. broken/partial math or citation mid-keystroke):
  // flatten both streams and align via prefix/suffix + local anchor + proportional estimate
  let flatMd = "";
  let flatMdCursor = 0;
  for (let c = 0; c < mdStream.textChunks.length; c++) {
    const chunk = mdStream.textChunks[c]!;
    if (mdStream.cursor.kind === "text" && mdStream.cursor.chunkIdx === c) {
      flatMdCursor = flatMd.length + mdStream.cursor.offset;
    }
    flatMd += chunk;
    if (c < mdStream.atoms.length) {
      if (mdStream.cursor.kind === "atom" && mdStream.cursor.atomIdx === c) {
        flatMdCursor = flatMd.length + (mdStream.cursor.side === "after" ? 1 : 0);
      }
      flatMd += "\uFFFC";
    }
  }

  const flatDomPositions: DomCharPos[] = [];
  for (let c = 0; c < domStream.textChunks.length; c++) {
    for (const p of domStream.textChunks[c]!) {
      flatDomPositions.push(p);
    }
    if (c < domStream.atoms.length) {
      const atomEl = domStream.atoms[c]!.el;
      const parent = atomEl.parentElement;
      const idx = parent ? Array.prototype.indexOf.call(parent.childNodes, atomEl) : -1;
      flatDomPositions.push({
        char: "\uFFFC",
        node: null,
        offset: 0,
        fallbackEl: parent ?? undefined,
        fallbackOffset: idx >= 0 ? idx : undefined,
      });
    }
  }

  if (flatDomPositions.length > 0) {
    const flatDomText = flatDomPositions.map((p) => p.char).join("");
    const domIdx = mapTextOffsetToDomIndex(flatMd, flatMdCursor, flatDomText);
    const found = findNearestPlacementInPositions(flatDomPositions, domIdx);
    if (found) return found;
  }

  // Ultimate fallback: start or end of a valid flow element inside targetEl
  const atEnd = localCursor > blockMd.length / 2;
  const leaf = atEnd ? findLastLeafFlowElement(targetEl) : findFirstLeafFlowElement(targetEl);
  return {
    node: leaf,
    offset: atEnd ? leaf.childNodes.length : 0,
  };
}

/**
 * Compute line start character offsets within `text` (0-based line indices).
 */
function computeLineStartOffsets(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

/**
 * Resolve where the synced preview cursor should be placed inside `previewRoot`
 * (`.prozen-split-preview`) for the given CodeMirror editor cursor snapshot.
 */
export function resolvePreviewCursorPlacement(
  previewRoot: HTMLElement,
  snapshot: EditorCursorSnapshot,
  options?: { allowBareR?: boolean },
): PreviewCursorPlacement | null {
  const targets = Array.from(
    previewRoot.querySelectorAll<HTMLElement>(`[${MARKERS.editingTargetAttr}="true"]`),
  );

  if (snapshot.isEmpty || snapshot.sliceText.trim().length === 0 || targets.length === 0) {
    return { node: previewRoot, offset: 0 };
  }

  const head = Math.max(0, Math.min(snapshot.sliceText.length, snapshot.head));
  const lineStarts = computeLineStartOffsets(snapshot.sliceText);

  // Determine 0-based line index within sliceText for `head`
  let cursorRelLine = 0;
  for (let i = 1; i < lineStarts.length; i++) {
    if (lineStarts[i]! <= head) {
      cursorRelLine = i;
    } else {
      break;
    }
  }
  const cursorLine = snapshot.startLine + cursorRelLine;

  // Match target block using `data-prozen-line` .. `data-prozen-line-end`
  interface TargetBlockMeta {
    el: HTMLElement;
    startLine: number;
    endLine: number;
  }
  const blocks: TargetBlockMeta[] = [];
  for (const el of targets) {
    const bStart = Number(el.getAttribute(MARKERS.lineAttr));
    const bEnd = Number(el.getAttribute(MARKERS.lineEndAttr));
    if (Number.isFinite(bStart) && Number.isFinite(bEnd)) {
      blocks.push({ el, startLine: bStart, endLine: Math.max(bStart + 1, bEnd) });
    }
  }

  if (blocks.length === 0) {
    return resolvePlacementInBlock(targets[0]!, snapshot.sliceText, head, options);
  }

  let chosen: TargetBlockMeta | null = null;
  let snapMode: "inside" | "start" | "end" = "inside";

  for (const b of blocks) {
    if (cursorLine >= b.startLine && cursorLine < b.endLine) {
      chosen = b;
      snapMode = "inside";
      break;
    }
  }

  if (!chosen) {
    // Cursor is on a blank line between blocks, before the first block, or after the last block
    let prev: TargetBlockMeta | null = null;
    let next: TargetBlockMeta | null = null;
    for (const b of blocks) {
      if (b.endLine <= cursorLine) {
        prev = b;
      } else if (!next && b.startLine > cursorLine) {
        next = b;
      }
    }
    if (prev && (!next || cursorLine - (prev.endLine - 1) <= next.startLine - cursorLine)) {
      chosen = prev;
      snapMode = "end";
    } else if (next) {
      chosen = next;
      snapMode = "start";
    } else {
      chosen = blocks[blocks.length - 1]!;
      snapMode = "end";
    }
  }

  // Extract raw Markdown slice corresponding to `[chosen.startLine, chosen.endLine)`
  const relStart = Math.max(0, Math.min(lineStarts.length - 1, chosen.startLine - snapshot.startLine));
  const relEnd = Math.max(relStart + 1, chosen.endLine - snapshot.startLine);
  const blockCharStart = lineStarts[relStart] ?? 0;
  let blockCharEnd =
    relEnd < lineStarts.length ? lineStarts[relEnd]! : snapshot.sliceText.length;

  // Strip trailing newline(s) belonging to the gap after this block
  while (blockCharEnd > blockCharStart && snapshot.sliceText.charCodeAt(blockCharEnd - 1) === 10) {
    blockCharEnd--;
  }

  const blockMd = snapshot.sliceText.slice(blockCharStart, blockCharEnd);
  let localCursor: number;
  if (snapMode === "start") {
    localCursor = 0;
  } else if (snapMode === "end") {
    localCursor = blockMd.length;
  } else {
    localCursor = Math.max(0, Math.min(blockMd.length, head - blockCharStart));
  }

  return resolvePlacementInBlock(chosen.el, blockMd, localCursor, options);
}

/**
 * Manages the visual synced cursor caret inside the live rendered preview pane.
 * Always call `clear()` right before DOM morphing and `sync()` right after morphing
 * or whenever the Markdown editor's cursor/selection moves.
 */
export class PreviewCursorController {
  private cursorEl: HTMLSpanElement | null = null;

  public get element(): HTMLSpanElement | null {
    return this.cursorEl;
  }

  public clear(): void {
    if (!this.cursorEl) return;
    const parent = this.cursorEl.parentNode;
    this.cursorEl.remove();
    this.cursorEl = null;
    if (parent && typeof parent.normalize === "function") {
      parent.normalize();
    }
  }

  public sync(
    previewRoot: HTMLElement | null,
    snapshot: EditorCursorSnapshot | null,
    options?: PreviewCursorOptions,
  ): boolean {
    this.clear();
    if (!previewRoot || !snapshot) return false;

    const placement = resolvePreviewCursorPlacement(previewRoot, snapshot, {
      allowBareR: options?.allowBareR,
    });
    if (!placement) return false;

    const doc = previewRoot.ownerDocument;
    const caret = doc.createElement("span");
    caret.className = "prozen-preview-cursor";
    caret.setAttribute("aria-hidden", "true");
    caret.setAttribute("data-prozen-preview-cursor", "true");
    if (options?.color) {
      caret.style.setProperty("--prozen-preview-cursor-color", options.color);
    }

    if (placement.node.nodeType === 3) {
      const textNode = placement.node as Text;
      const parent = textNode.parentNode;
      if (!parent) return false;
      const len = textNode.data.length;
      const clamped = Math.max(0, Math.min(len, placement.offset));
      if (clamped === 0) {
        parent.insertBefore(caret, textNode);
      } else if (clamped >= len) {
        parent.insertBefore(caret, textNode.nextSibling);
      } else {
        const after = textNode.splitText(clamped);
        parent.insertBefore(caret, after);
      }
    } else if (placement.node.nodeType === 1) {
      const el = placement.node as Element;
      const refNode = el.childNodes[placement.offset] ?? null;
      el.insertBefore(caret, refNode);
    } else {
      return false;
    }

    this.cursorEl = caret;
    return true;
  }
}
