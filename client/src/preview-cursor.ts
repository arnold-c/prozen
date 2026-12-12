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

export interface DomBoundaryPoint {
  node: Node;
  offset: number;
}

export interface ReverseCursorOptions {
  allowBareR?: boolean;
  knownCitations?: ReadonlySet<string> | Record<string, unknown>;
}

export interface ResolvedMarkdownSelection {
  anchor: number;
  head: number;
  /** True when the click/drag touched an opaque atom (math, inline code, citation, etc.) or formatted span and was snapped safely to its start. */
  protectedHit: boolean;
}

type AtomKind = "math" | "inline-code" | "citation" | "xref" | "footnote" | "image";
type ReverseAtomKind = AtomKind | "formatted";

export interface MdReverseCharOffset {
  start: number;
  end: number;
}

export interface MdReverseAtom {
  kind: ReverseAtomKind;
  srcStart: number;
  srcEnd: number;
}

export interface MdReverseStream {
  /** Visible plain-text chunks interleaved around protected atoms/formatted spans */
  textChunks: string[];
  /** Per-character Markdown `[start, end)` offsets matching each entry of `textChunks` */
  charOffsets: MdReverseCharOffset[][];
  /** Markdown offset at the start of each chunk (used when a chunk is empty) */
  chunkStartOffsets: number[];
  /** Protected atoms (math, inline-code, citations, xrefs, footnotes, images) and formatted spans */
  atoms: MdReverseAtom[];
}

const FORMATTED_INLINE_TAGS = new Set([
  "STRONG",
  "B",
  "EM",
  "I",
  "DEL",
  "S",
  "A",
  "SUB",
  "SUP",
  "MARK",
  "U",
  "KBD",
  "Q",
  "CITE",
  "ABBR",
]);

const FORMATTED_HTML_TAG_RE =
  /^<(strong|b|em|i|del|s|a|sub|sup|mark|u|code|kbd|q|cite|abbr|span)(?:\s[^>\n]*)?>/i;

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

// ---------------------------------------------------------------------------
// Reverse mapping: Rendered preview DOM point/selection -> Markdown offset
// ---------------------------------------------------------------------------

function isKnownCitationKey(
  key: string,
  knownCitations?: ReadonlySet<string> | Record<string, unknown>,
): boolean {
  if (!knownCitations) return false;
  if (knownCitations instanceof Set) return knownCitations.has(key);
  return Object.prototype.hasOwnProperty.call(knownCitations, key);
}

function classifyReverseDomAtom(el: Element, rootEl: Element): ReverseAtomKind | null {
  const baseAtom = classifyDomAtom(el);
  if (baseAtom) return baseAtom;
  const tag = el.tagName;
  if (FORMATTED_INLINE_TAGS.has(tag)) return "formatted";
  if (tag === "CODE" && rootEl.tagName !== "PRE" && el.parentElement?.tagName !== "PRE") {
    return "formatted";
  }
  if (tag === "SPAN" && el.attributes.length > 0) {
    return "formatted";
  }
  return null;
}

function isDisplayMathBlock(el: Element): boolean {
  return (
    el.classList.contains("math") ||
    el.classList.contains("katex-display") ||
    (el.children.length === 1 && Boolean(el.firstElementChild?.classList.contains("katex-display")))
  );
}

/**
 * Find the closing index (exclusive) of an emphasis/strong span starting at `start`
 * with `run` (1..3) copies of `marker` (`*` or `_`).
 * Returns `-1` if unmatched before `end` or a blank line.
 */
function findClosingEmphasisEnd(
  md: string,
  start: number,
  end: number,
  marker: "*" | "_",
  run: number,
): number {
  const prevOpen = start > 0 ? md[start - 1] : undefined;
  const nextOpen = start + run < end ? md[start + run] : undefined;
  if (!nextOpen || /\s/.test(nextOpen)) return -1;
  if (marker === "_" && isAsciiWordChar(prevOpen)) return -1;

  let remaining = run;
  let j = start + run;
  while (j < end) {
    const ch = md[j]!;
    if (ch === "\\" && j + 1 < end) {
      j += 2;
      continue;
    }
    if (ch === "\n" && md[j + 1] === "\n") {
      return -1;
    }
    // Skip inline code spans so delimiters inside code don't prematurely close formatting
    if (ch === "`") {
      let ticks = 1;
      while (j + ticks < end && md[j + ticks] === "`") ticks++;
      const closeTicks = md.indexOf("`".repeat(ticks), j + ticks);
      if (closeTicks !== -1 && closeTicks + ticks <= end) {
        j = closeTicks + ticks;
        continue;
      }
    }
    // Skip inline math `$...$`
    if (ch === "$" && md[j + 1] !== "$" && md[j + 1] && !/\s/.test(md[j + 1]!)) {
      let k = j + 1;
      let closeMath = -1;
      while (k < end && md[k] !== "\n") {
        if (md[k] === "\\" && k + 1 < end) {
          k += 2;
          continue;
        }
        if (md[k] === "$" && md[k - 1] !== " " && md[k - 1] !== "\t") {
          const after = md[k + 1];
          if (!after || !/[0-9]/.test(after)) {
            closeMath = k;
            break;
          }
        }
        k++;
      }
      if (closeMath !== -1) {
        j = closeMath + 1;
        continue;
      }
    }

    if (ch === marker) {
      let r = 1;
      while (j + r < end && md[j + r] === marker && r < 3) r++;
      const prev = j > start ? md[j - 1] : undefined;
      const next = j + r < end ? md[j + r] : undefined;
      const canClose =
        prev !== undefined && !/\s/.test(prev) && (marker !== "_" || !isAsciiWordChar(next));
      const canOpen =
        next !== undefined && !/\s/.test(next) && (marker !== "_" || !isAsciiWordChar(prev));

      if (canClose) {
        if (r <= remaining) {
          remaining -= r;
          if (remaining === 0) return j + r;
        } else {
          return j + remaining;
        }
      } else if (canOpen) {
        remaining += r;
      }
      j += r;
      continue;
    }
    j++;
  }
  return -1;
}

function findClosingStrikethroughEnd(md: string, start: number, end: number): number {
  const nextOpen = start + 2 < end ? md[start + 2] : undefined;
  if (!nextOpen || /\s/.test(nextOpen)) return -1;
  let j = start + 2;
  while (j + 1 < end) {
    const ch = md[j]!;
    if (ch === "\\" && j + 1 < end) {
      j += 2;
      continue;
    }
    if (ch === "\n" && md[j + 1] === "\n") return -1;
    if (ch === "`") {
      let ticks = 1;
      while (j + ticks < end && md[j + ticks] === "`") ticks++;
      const closeTicks = md.indexOf("`".repeat(ticks), j + ticks);
      if (closeTicks !== -1 && closeTicks + ticks <= end) {
        j = closeTicks + ticks;
        continue;
      }
    }
    if (ch === "~" && md[j + 1] === "~" && !/\s/.test(md[j - 1] ?? " ")) {
      return j + 2;
    }
    j++;
  }
  return -1;
}

function findClosingInlineHtmlEnd(md: string, start: number, end: number, tagName: string): number {
  const lower = tagName.toLowerCase();
  const openRe = new RegExp(`^<${lower}(?:\\s[^>\\n]*)?>`, "i");
  const closeRe = new RegExp(`^<\\/${lower}\\s*>`, "i");
  const firstClose = md.indexOf(">", start);
  if (firstClose === -1 || firstClose >= end) return -1;
  if (md[firstClose - 1] === "/") return -1;

  let depth = 1;
  let j = firstClose + 1;
  while (j < end) {
    if (md[j] === "\n" && md[j + 1] === "\n") return -1;
    if (md[j] === "<") {
      const rest = md.slice(j, end);
      const cm = rest.match(closeRe);
      if (cm) {
        depth--;
        j += cm[0].length;
        if (depth === 0) return j;
        continue;
      }
      const om = rest.match(openRe);
      if (om && !om[0].endsWith("/>")) {
        depth++;
        j += om[0].length;
        continue;
      }
    }
    j++;
  }
  return -1;
}

/**
 * Parse a Markdown block into visible plain-text chunks with exact per-character source offsets,
 * treating both opaque atoms (math, inline executable code, citations, xrefs, footnotes, images)
 * AND inline formatted spans (`**bold**`, `*italic*`, `` `code` ``, `~~strike~~`, `[links](...)`,
 * Pandoc spans, inline HTML formatting) as protected atoms with exact `[srcStart, srcEnd]` bounds.
 */
export function parseMarkdownReverseStream(
  md: string,
  options?: ReverseCursorOptions & { isTable?: boolean },
): MdReverseStream {
  const allowBareR = Boolean(options?.allowBareR);
  const isTable = Boolean(options?.isTable);
  const knownCitations = options?.knownCitations;

  const textChunks: string[] = [""];
  const charOffsets: MdReverseCharOffset[][] = [[]];
  const chunkStartOffsets: number[] = [0];
  const atoms: MdReverseAtom[] = [];
  let prevWasSpace = true;
  let chunkHasRecordedStart = false;

  const recordChunkStart = (srcPos: number) => {
    if (!chunkHasRecordedStart) {
      chunkStartOffsets[chunkStartOffsets.length - 1] = srcPos;
      chunkHasRecordedStart = true;
    }
  };

  const emitChar = (ch: string, start: number, end: number) => {
    recordChunkStart(start);
    const idx = textChunks.length - 1;
    textChunks[idx] += ch;
    charOffsets[idx]!.push({ start, end });
    prevWasSpace = false;
  };

  const emitSpace = (start: number, end: number) => {
    if (!prevWasSpace) {
      recordChunkStart(start);
      const idx = textChunks.length - 1;
      textChunks[idx] += " ";
      charOffsets[idx]!.push({ start, end });
      prevWasSpace = true;
    }
  };

  const emitAtom = (kind: ReverseAtomKind, srcStart: number, srcEnd: number) => {
    recordChunkStart(srcStart);
    atoms.push({ kind, srcStart, srcEnd });
    textChunks.push("");
    charOffsets.push([]);
    chunkStartOffsets.push(srcEnd);
    chunkHasRecordedStart = true;
    prevWasSpace = false;
  };

  let i = 0;
  const end = md.length;
  let atLineStart = true;
  let isHeadingOrCaptionLine = false;

  while (i < end) {
    if (atLineStart) {
      atLineStart = false;
      isHeadingOrCaptionLine = false;

      const nlIdx = md.indexOf("\n", i);
      const lineEnd = nlIdx === -1 || nlIdx > end ? end : nlIdx;
      const lineStr = md.slice(i, lineEnd);

      if (isTable && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lineStr) && lineStr.includes("-")) {
        i = lineEnd < end ? lineEnd + 1 : lineEnd;
        atLineStart = true;
        continue;
      }

      while (i < lineEnd && (md[i] === " " || md[i] === "\t")) i++;

      if (isTable && md[i] === ":" && (md[i + 1] === " " || md[i + 1] === "\t")) {
        i++;
        while (i < lineEnd && (md[i] === " " || md[i] === "\t")) i++;
        isHeadingOrCaptionLine = true;
      }

      while (i < lineEnd && md[i] === ">") {
        i++;
        if (i < lineEnd && (md[i] === " " || md[i] === "\t")) i++;
        while (i < lineEnd && (md[i] === " " || md[i] === "\t")) i++;
      }

      const headingMatch = md.slice(i, lineEnd).match(/^#{1,6}(?:[ \t]+|$)/);
      if (headingMatch) {
        i += headingMatch[0].length;
        isHeadingOrCaptionLine = true;
      } else {
        const listMatch = md
          .slice(i, lineEnd)
          .match(/^(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/);
        if (listMatch) {
          i += listMatch[0].length;
        } else {
          const fnDefMatch = md.slice(i, lineEnd).match(/^\[\^[^\]]+\]:[ \t]*/);
          if (fnDefMatch) {
            i += fnDefMatch[0].length;
          }
        }
      }

      if (isTable && i < lineEnd && md[i] === "|") {
        i++;
        while (i < lineEnd && (md[i] === " " || md[i] === "\t")) i++;
      }

      recordChunkStart(i);
      if (i >= end) break;
    }

    const ch = md[i]!;

    // Newline -> space separator
    if (ch === "\n" || ch === "\r") {
      const wsStart = i;
      while (i < end && (md[i] === "\n" || md[i] === "\r" || md[i] === " " || md[i] === "\t")) {
        if (md[i] === "\n") {
          i++;
          atLineStart = true;
          break;
        }
        i++;
      }
      emitSpace(wsStart, i);
      continue;
    }

    // Trailing Pandoc attribute block on headings/captions
    if (isHeadingOrCaptionLine && (ch === " " || ch === "\t" || ch === "{")) {
      const nlIdx = md.indexOf("\n", i);
      const lineEnd = nlIdx === -1 || nlIdx > end ? end : nlIdx;
      const rest = md.slice(i, lineEnd);
      if (/^[ \t]*\{[^}\n]*\}[ \t]*$/.test(rest) || /^[ \t]+#+[ \t]*$/.test(rest)) {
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
      emitSpace(wsStart, i);
      continue;
    }

    // Backslash escape
    if (ch === "\\" && i + 1 < end && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/.test(md[i + 1]!)) {
      emitChar(md[i + 1]!, i, i + 2);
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

    // Inline code `` `...` `` (executable OR formatted code span -> protected atom)
    if (ch === "`") {
      let ticks = 1;
      while (i + ticks < end && md[i + ticks] === "`") ticks++;
      const delim = "`".repeat(ticks);
      const closeIdx = md.indexOf(delim, i + ticks);
      if (closeIdx !== -1 && closeIdx + ticks <= end) {
        const rawInner = md.slice(i + ticks, closeIdx);
        const isExec = ticks === 1 && parseInlineExecutable(rawInner, { allowBareR }) !== null;
        emitAtom(isExec ? "inline-code" : "formatted", i, closeIdx + ticks);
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

    // Bracketed citation `[@key]`, links `[label](url)`, reference links `[label][ref]`, Pandoc spans `[text]{.attrs}`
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

      const closeBracket = findClosingBracket(md, i);
      if (closeBracket !== -1 && closeBracket < end) {
        const after = md[closeBracket + 1];
        if (after === "(") {
          const closeParen = findClosingParen(md, closeBracket + 1);
          if (closeParen !== -1 && closeParen < end) {
            emitAtom("formatted", i, closeParen + 1);
            i = closeParen + 1;
            continue;
          }
        } else if (after === "[") {
          const closeRef = findClosingBracket(md, closeBracket + 1);
          if (closeRef !== -1 && closeRef < end) {
            emitAtom("formatted", i, closeRef + 1);
            i = closeRef + 1;
            continue;
          }
        } else if (after === "{") {
          const closeBrace = findClosingBrace(md, closeBracket + 1);
          if (closeBrace !== -1 && closeBrace < end) {
            emitAtom("formatted", i, closeBrace + 1);
            i = closeBrace + 1;
            continue;
          }
        }
      }
    }

    // Bare cross-reference `@fig-...` or known bare citation `@key`
    if (
      (ch === "@" || (ch === "-" && md[i + 1] === "@")) &&
      (i === 0 || /[\s(\[{;,]/.test(md[i - 1]!))
    ) {
      const xrefMatch = md
        .slice(i, end)
        .match(/^-?@(?:fig|tbl|eq|sec|lst|thm|lem|cor|prp|cnj|def|exm|exr)-[a-zA-Z0-9_-]+/);
      if (xrefMatch) {
        emitAtom("xref", i, i + xrefMatch[0].length);
        i += xrefMatch[0].length;
        continue;
      }
      if (knownCitations) {
        const bareCiteMatch = md
          .slice(i, end)
          .match(/^-?@([a-zA-Z0-9_][a-zA-Z0-9_:-]*[a-zA-Z0-9_]|[a-zA-Z0-9_])/);
        if (bareCiteMatch && isKnownCitationKey(bareCiteMatch[1]!, knownCitations)) {
          emitAtom("citation", i, i + bareCiteMatch[0].length);
          i += bareCiteMatch[0].length;
          continue;
        }
      }
    }

    // Inline HTML tags
    if (ch === "<") {
      const fmtOpen = md.slice(i, end).match(FORMATTED_HTML_TAG_RE);
      if (fmtOpen) {
        const closeEnd = findClosingInlineHtmlEnd(md, i, end, fmtOpen[1]!);
        if (closeEnd !== -1) {
          emitAtom("formatted", i, closeEnd);
          i = closeEnd;
          continue;
        }
      }
      const htmlMatch = md.slice(i, end).match(/^<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>\n]*)?\/?>/);
      if (htmlMatch) {
        const tag = htmlMatch[0];
        if (/^<br\b/i.test(tag)) {
          emitSpace(i, i + tag.length);
        }
        i += tag.length;
        continue;
      }
    }

    // Emphasis / strong (`*`, `**`, `***`, `_`, `__`, `___`) -> protected formatted atom
    if (ch === "*" || ch === "_") {
      let run = 1;
      while (i + run < end && md[i + run] === ch && run < 3) run++;
      const closeEnd = findClosingEmphasisEnd(md, i, end, ch, run);
      if (closeEnd !== -1) {
        emitAtom("formatted", i, closeEnd);
        i = closeEnd;
        continue;
      }
    }

    // Strikethrough (`~~...~~`) -> protected formatted atom
    if (ch === "~" && md[i + 1] === "~") {
      const closeEnd = findClosingStrikethroughEnd(md, i, end);
      if (closeEnd !== -1) {
        emitAtom("formatted", i, closeEnd);
        i = closeEnd;
        continue;
      }
    }

    // Normal visible plain-text character
    emitChar(ch, i, i + 1);
    i++;
  }

  // Trim trailing normalized space on the final chunk when no atoms follow
  const lastIdx = textChunks.length - 1;
  if (atoms.length === 0 && textChunks[lastIdx]!.endsWith(" ")) {
    textChunks[lastIdx] = textChunks[lastIdx]!.trimEnd();
    charOffsets[lastIdx]!.length = textChunks[lastIdx]!.length;
  }

  return { textChunks, charOffsets, chunkStartOffsets, atoms };
}

type DomReverseLoc =
  | { kind: "text"; chunkIdx: number; offset: number }
  | { kind: "atom"; atomIdx: number };

interface DomReverseStreamResult {
  textChunks: DomCharPos[][];
  atoms: Array<{ kind: ReverseAtomKind; el: Element }>;
  locations: Array<DomReverseLoc | null>;
}

/**
 * Walk a rendered preview block in reverse mode (treating opaque atoms AND inline formatted
 * elements as protected atoms) and capture the stream location of each requested DOM boundary point.
 */
function walkDomReverseStream(
  rootEl: Element,
  points: Array<DomBoundaryPoint | null>,
): DomReverseStreamResult {
  const textChunks: DomCharPos[][] = [[]];
  const atoms: Array<{ kind: ReverseAtomKind; el: Element }> = [];
  const locations: Array<DomReverseLoc | null> = points.map(() => null);
  let prevWasSpace = true;

  const currentLoc = (): DomReverseLoc => ({
    kind: "text",
    chunkIdx: textChunks.length - 1,
    offset: textChunks[textChunks.length - 1]!.length,
  });

  const captureForElementOffset = (el: Element, childOffset: number) => {
    for (let p = 0; p < points.length; p++) {
      const pt = points[p];
      if (!locations[p] && pt && pt.node === el && pt.offset === childOffset) {
        locations[p] = currentLoc();
      }
    }
  };

  const captureInsideIgnored = (el: Element) => {
    for (let p = 0; p < points.length; p++) {
      const pt = points[p];
      if (!locations[p] && pt && (pt.node === el || el.contains(pt.node))) {
        locations[p] = currentLoc();
      }
    }
  };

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
        for (let p = 0; p < points.length; p++) {
          const pt = points[p];
          if (!locations[p] && pt && pt.node === textNode && pt.offset <= i) {
            locations[p] = currentLoc();
          }
        }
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
      for (let p = 0; p < points.length; p++) {
        const pt = points[p];
        if (!locations[p] && pt && pt.node === textNode) {
          locations[p] = currentLoc();
        }
      }
      return;
    }

    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (isIgnoredDomElement(el)) {
      captureInsideIgnored(el);
      return;
    }

    if (el !== rootEl) {
      const atomKind = classifyReverseDomAtom(el, rootEl);
      if (atomKind) {
        const atomIdx = atoms.length;
        for (let p = 0; p < points.length; p++) {
          const pt = points[p];
          if (!locations[p] && pt && (pt.node === el || el.contains(pt.node))) {
            locations[p] = { kind: "atom", atomIdx };
          }
        }
        atoms.push({ kind: atomKind, el });
        textChunks.push([]);
        prevWasSpace = false;
        return;
      }
    }

    if (el.tagName === "BR") {
      captureInsideIgnored(el);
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

    const childCount = el.childNodes.length;
    for (let i = 0; i < childCount; i++) {
      captureForElementOffset(el, i);
      walk(el.childNodes[i]!);
    }
    captureForElementOffset(el, childCount);

    // Handle out-of-range element offsets safely
    for (let p = 0; p < points.length; p++) {
      const pt = points[p];
      if (!locations[p] && pt && pt.node === el && pt.offset > childCount) {
        locations[p] = currentLoc();
      }
    }

    if (isBlockChild) {
      pushSpaceSep(el, el.childNodes.length);
    }
  };

  walk(rootEl);

  const lastChunk = textChunks[textChunks.length - 1]!;
  while (lastChunk.length > 0 && lastChunk[lastChunk.length - 1]!.char === " ") {
    lastChunk.pop();
  }
  for (let p = 0; p < locations.length; p++) {
    const loc = locations[p];
    if (loc && loc.kind === "text") {
      const len = textChunks[loc.chunkIdx]?.length ?? 0;
      if (loc.offset > len) {
        loc.offset = len;
      }
    }
  }

  return { textChunks, atoms, locations };
}

function mapChunkOffsetToSource(
  mdStream: MdReverseStream,
  chunkIdx: number,
  mdOffset: number,
): number {
  const offsets = mdStream.charOffsets[chunkIdx] ?? [];
  if (offsets.length === 0) {
    return mdStream.chunkStartOffsets[chunkIdx] ?? 0;
  }
  if (mdOffset <= 0) {
    return offsets[0]!.start;
  }
  if (mdOffset >= offsets.length) {
    return offsets[offsets.length - 1]!.end;
  }
  return offsets[mdOffset]!.start;
}

function resolveFencedCodeReverseOffset(
  preEl: Element,
  blockMd: string,
  point: DomBoundaryPoint,
): number | null {
  const codeEl = preEl.querySelector("code") ?? preEl;
  const firstNl = blockMd.indexOf("\n");
  const innerStart = firstNl === -1 ? blockMd.length : firstNl + 1;
  let innerEnd = blockMd.length;

  const trimmedEnd = blockMd.trimEnd();
  const lastNl = trimmedEnd.lastIndexOf("\n");
  if (lastNl >= innerStart) {
    const lastLine = trimmedEnd.slice(lastNl + 1).trim();
    if (/^(?:`{3,}|~{3,})$/.test(lastLine)) {
      innerEnd = lastNl + 1;
    }
  }

  let consumed = 0;
  let found: number | null = null;

  const walk = (node: Node) => {
    if (found !== null) return;
    if (node.nodeType === 3) {
      const textNode = node as Text;
      if (point.node === textNode) {
        found = consumed + Math.max(0, Math.min(textNode.data.length, point.offset));
        return;
      }
      consumed += textNode.data.length;
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (isIgnoredDomElement(el)) return;
    const count = el.childNodes.length;
    for (let i = 0; i < count; i++) {
      if (point.node === el && point.offset === i) {
        found = consumed;
        return;
      }
      walk(el.childNodes[i]!);
      if (found !== null) return;
    }
    if (point.node === el && point.offset >= count) {
      found = consumed;
    }
  };

  walk(codeEl);
  if (found === null) return null;
  const clamped = Math.max(0, Math.min(innerEnd - innerStart, found));
  return innerStart + clamped;
}

/**
 * Resolve a DOM click point or drag selection inside a single rendered prose block (`targetEl`)
 * back to Markdown source offsets within `blockMd`.
 *
 * - Clicking/dragging on opaque atoms (math, inline code, citations, xrefs, footnotes, images)
 *   or formatted text (`**bold**`, `*italic*`, `` `code` ``, `[links](...)`, `~~strike~~`, etc.)
 *   always snaps cleanly to a collapsed caret at the **beginning** of that atom/formatted span
 *   (or beginning of a display math block) so typing cannot accidentally corrupt it.
 * - Dragging strictly inside plain text (without touching any protected atom/formatted span)
 *   returns the exact `[anchor, head]` range in Markdown.
 */
export function resolveMarkdownOffsetInBlock(
  targetEl: Element,
  blockMd: string,
  anchorPoint: DomBoundaryPoint | null,
  focusPoint?: DomBoundaryPoint | null,
  options?: ReverseCursorOptions & { fallbackTarget?: Element | null },
): ResolvedMarkdownSelection | null {
  // 1. Display math block: always snap to the beginning of the block
  if (isDisplayMathBlock(targetEl)) {
    return { anchor: 0, head: 0, protectedHit: true };
  }

  // 2. Editable non-executable fenced code block
  if (targetEl.tagName === "PRE") {
    if (!anchorPoint) return null;
    const a = resolveFencedCodeReverseOffset(targetEl, blockMd, anchorPoint);
    if (a === null) return null;
    if (!focusPoint || (focusPoint.node === anchorPoint.node && focusPoint.offset === anchorPoint.offset)) {
      return { anchor: a, head: a, protectedHit: false };
    }
    const h = resolveFencedCodeReverseOffset(targetEl, blockMd, focusPoint);
    return { anchor: a, head: h ?? a, protectedHit: false };
  }

  const hasSeparateFocus =
    Boolean(focusPoint) &&
    Boolean(anchorPoint) &&
    (focusPoint!.node !== anchorPoint!.node || focusPoint!.offset !== anchorPoint!.offset);

  const queryPoints: Array<DomBoundaryPoint | null> = hasSeparateFocus
    ? [anchorPoint, focusPoint ?? null]
    : [anchorPoint];

  const domWalk = walkDomReverseStream(targetEl, queryPoints);
  let anchorLoc = domWalk.locations[0] ?? null;
  let focusLoc = hasSeparateFocus ? (domWalk.locations[1] ?? null) : anchorLoc;

  // Fallback: if click target was an atom/formatted element without a captured text selection point
  if (!anchorLoc && options?.fallbackTarget) {
    for (let k = 0; k < domWalk.atoms.length; k++) {
      const atomEl = domWalk.atoms[k]!.el;
      if (atomEl === options.fallbackTarget || atomEl.contains(options.fallbackTarget)) {
        anchorLoc = { kind: "atom", atomIdx: k };
        focusLoc = anchorLoc;
        break;
      }
    }
  }

  if (!anchorLoc) return null;

  const isTable = targetEl.tagName === "TABLE";
  const mdStream = parseMarkdownReverseStream(blockMd, {
    allowBareR: options?.allowBareR,
    knownCitations: options?.knownCitations,
    isTable,
  });

  const mapLoc = (
    loc: DomReverseLoc,
  ): { offset: number; protectedHit: boolean; chunkIdx: number } => {
    // Fast & exact path: atom counts match
    if (mdStream.atoms.length === domWalk.atoms.length) {
      if (loc.kind === "atom") {
        const atom = mdStream.atoms[loc.atomIdx];
        return {
          offset: atom ? atom.srcStart : 0,
          protectedHit: true,
          chunkIdx: -1,
        };
      }
      const domChunkText = (domWalk.textChunks[loc.chunkIdx] ?? []).map((p) => p.char).join("");
      const mdChunkText = mdStream.textChunks[loc.chunkIdx] ?? "";
      const mdIdx = mapTextOffsetToDomIndex(domChunkText, loc.offset, mdChunkText);
      return {
        offset: mapChunkOffsetToSource(mdStream, loc.chunkIdx, mdIdx),
        protectedHit: false,
        chunkIdx: loc.chunkIdx,
      };
    }

    // Fallback path when atom counts diverge (e.g., partial/broken syntax mid-keystroke)
    let flatDom = "";
    let flatDomOffset = 0;
    for (let c = 0; c < domWalk.textChunks.length; c++) {
      const chunkText = domWalk.textChunks[c]!.map((p) => p.char).join("");
      if (loc.kind === "text" && loc.chunkIdx === c) {
        flatDomOffset = flatDom.length + loc.offset;
      }
      flatDom += chunkText;
      if (c < domWalk.atoms.length) {
        if (loc.kind === "atom" && loc.atomIdx === c) {
          flatDomOffset = flatDom.length;
        }
        flatDom += "\uFFFC";
      }
    }

    let flatMd = "";
    const flatMdOffsets: MdReverseCharOffset[] = [];
    for (let c = 0; c < mdStream.textChunks.length; c++) {
      const chunkText = mdStream.textChunks[c]!;
      const chunkOffsets = mdStream.charOffsets[c]!;
      flatMd += chunkText;
      for (const o of chunkOffsets) {
        flatMdOffsets.push(o);
      }
      if (c < mdStream.atoms.length) {
        const atom = mdStream.atoms[c]!;
        flatMd += "\uFFFC";
        flatMdOffsets.push({ start: atom.srcStart, end: atom.srcEnd });
      }
    }

    const mappedIdx = mapTextOffsetToDomIndex(flatDom, flatDomOffset, flatMd);
    let srcOffset: number;
    if (flatMdOffsets.length === 0) {
      srcOffset = mdStream.chunkStartOffsets[0] ?? 0;
    } else if (mappedIdx <= 0) {
      srcOffset = flatMdOffsets[0]!.start;
    } else if (mappedIdx >= flatMdOffsets.length) {
      srcOffset = flatMdOffsets[flatMdOffsets.length - 1]!.end;
    } else {
      srcOffset = flatMdOffsets[mappedIdx]!.start;
    }

    // If DOM point landed inside a protected atom, snap to the start of any containing/nearby MD atom
    if (loc.kind === "atom") {
      for (const atom of mdStream.atoms) {
        if (srcOffset >= atom.srcStart && srcOffset <= atom.srcEnd) {
          return { offset: atom.srcStart, protectedHit: true, chunkIdx: -1 };
        }
      }
      return { offset: srcOffset, protectedHit: true, chunkIdx: -1 };
    }

    return { offset: srcOffset, protectedHit: false, chunkIdx: -1 };
  };

  const mappedAnchor = mapLoc(anchorLoc);
  if (!hasSeparateFocus || !focusLoc) {
    return {
      anchor: mappedAnchor.offset,
      head: mappedAnchor.offset,
      protectedHit: mappedAnchor.protectedHit,
    };
  }

  const mappedFocus = mapLoc(focusLoc);

  // If either endpoint landed inside an opaque atom or formatted span, collapse safely to its start
  if (mappedAnchor.protectedHit || mappedFocus.protectedHit) {
    const snapOffset =
      mappedAnchor.protectedHit && mappedFocus.protectedHit
        ? Math.min(mappedAnchor.offset, mappedFocus.offset)
        : mappedAnchor.protectedHit
          ? mappedAnchor.offset
          : mappedFocus.offset;
    return { anchor: snapOffset, head: snapOffset, protectedHit: true };
  }

  // If the dragged range crosses any protected atom or formatted span, collapse safely to
  // the start of the first touched protected atom so typing cannot accidentally corrupt it
  const minOff = Math.min(mappedAnchor.offset, mappedFocus.offset);
  const maxOff = Math.max(mappedAnchor.offset, mappedFocus.offset);
  if (maxOff > minOff) {
    for (const atom of mdStream.atoms) {
      if (atom.srcStart < maxOff && atom.srcEnd > minOff) {
        return { anchor: atom.srcStart, head: atom.srcStart, protectedHit: true };
      }
    }
  }

  return {
    anchor: mappedAnchor.offset,
    head: mappedFocus.offset,
    protectedHit: false,
  };
}

function findEnclosingTargetBlock(previewRoot: HTMLElement, node: Node | null): HTMLElement | null {
  if (!node) return null;
  const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
  if (!el) return null;
  const target = el.closest<HTMLElement>(`[${MARKERS.editingTargetAttr}="true"]`);
  if (!target || !previewRoot.contains(target)) return null;
  return target;
}

function sliceBlockMarkdown(
  snapshot: EditorCursorSnapshot,
  targetEl: HTMLElement,
): { blockMd: string; blockCharStart: number } {
  const bStart = Number(targetEl.getAttribute(MARKERS.lineAttr));
  const bEnd = Number(targetEl.getAttribute(MARKERS.lineEndAttr));
  if (!Number.isFinite(bStart) || !Number.isFinite(bEnd)) {
    return { blockMd: snapshot.sliceText, blockCharStart: 0 };
  }
  const lineStarts = computeLineStartOffsets(snapshot.sliceText);
  const effectiveEnd = Math.max(bStart + 1, bEnd);
  const relStart = Math.max(0, Math.min(lineStarts.length - 1, bStart - snapshot.startLine));
  const relEnd = Math.max(relStart + 1, effectiveEnd - snapshot.startLine);
  const blockCharStart = lineStarts[relStart] ?? 0;
  let blockCharEnd =
    relEnd < lineStarts.length ? lineStarts[relEnd]! : snapshot.sliceText.length;

  while (blockCharEnd > blockCharStart && snapshot.sliceText.charCodeAt(blockCharEnd - 1) === 10) {
    blockCharEnd--;
  }

  return {
    blockMd: snapshot.sliceText.slice(blockCharStart, blockCharEnd),
    blockCharStart,
  };
}

/**
 * Resolve a DOM click or drag selection inside `.prozen-split-preview` back to exact
 * Markdown slice offsets `[anchor, head]` for `ProzenBlockEditor.setSelection`.
 */
export function resolveMarkdownSelectionFromPreview(
  previewRoot: HTMLElement,
  snapshot: EditorCursorSnapshot,
  selection: {
    anchor: DomBoundaryPoint | null;
    focus?: DomBoundaryPoint | null;
    fallbackTarget?: Element | null;
  },
  options?: ReverseCursorOptions,
): ResolvedMarkdownSelection | null {
  if (snapshot.isEmpty || snapshot.sliceText.length === 0) {
    return { anchor: 0, head: 0, protectedHit: false };
  }

  const anchorBlock =
    findEnclosingTargetBlock(previewRoot, selection.anchor?.node ?? null) ??
    findEnclosingTargetBlock(previewRoot, selection.fallbackTarget ?? null);
  if (!anchorBlock) return null;

  const focusBlock = selection.focus
    ? findEnclosingTargetBlock(previewRoot, selection.focus.node)
    : anchorBlock;

  const { blockMd, blockCharStart } = sliceBlockMarkdown(snapshot, anchorBlock);

  // If drag spans across two distinct blocks, collapse cleanly to the anchor block position
  // to avoid accidentally selecting across block delimiters (headings, list markers, math blocks).
  const effectiveFocus = focusBlock === anchorBlock ? (selection.focus ?? null) : null;

  const resolved = resolveMarkdownOffsetInBlock(
    anchorBlock,
    blockMd,
    selection.anchor,
    effectiveFocus,
    {
      allowBareR: options?.allowBareR,
      knownCitations: options?.knownCitations,
      fallbackTarget: selection.fallbackTarget,
    },
  );
  if (!resolved) return null;

  return {
    anchor: Math.max(0, Math.min(snapshot.sliceText.length, blockCharStart + resolved.anchor)),
    head: Math.max(0, Math.min(snapshot.sliceText.length, blockCharStart + resolved.head)),
    protectedHit: resolved.protectedHit,
  };
}

interface CssHighlightRegistryLike {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

const PREVIEW_SELECTION_HIGHLIGHT_NAME = "prozen-preview-selection";

function getCssHighlights(): CssHighlightRegistryLike | null {
  const g = globalThis as unknown as {
    CSS?: { highlights?: CssHighlightRegistryLike };
    Highlight?: new (...ranges: Range[]) => unknown;
  };
  if (g.CSS?.highlights && typeof g.Highlight === "function") {
    return g.CSS.highlights;
  }
  return null;
}

function buildOrderedRange(
  doc: Document,
  from: PreviewCursorPlacement,
  to: PreviewCursorPlacement,
): Range | null {
  if (typeof doc.createRange !== "function") return null;
  try {
    const range = doc.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    if (range.collapsed) return null;
    return range;
  } catch {
    return null;
  }
}

/**
 * Manages the visual synced cursor caret AND mirrored range selection highlight inside the
 * live rendered preview pane.
 * Always call `clear()` right before DOM morphing and `sync()` right after morphing
 * or whenever the Markdown editor's cursor/selection moves.
 */
export class PreviewCursorController {
  private cursorEl: HTMLSpanElement | null = null;
  private selectionRange: Range | null = null;
  private selectionLayerEl: HTMLDivElement | null = null;

  public get element(): HTMLSpanElement | null {
    return this.cursorEl;
  }

  public getSelectionRange(): Range | null {
    return this.selectionRange;
  }

  private clearSelectionHighlight(): void {
    this.selectionRange = null;
    const registry = getCssHighlights();
    if (registry) {
      try {
        registry.delete(PREVIEW_SELECTION_HIGHLIGHT_NAME);
      } catch {
        // Ignore unsupported highlight cleanup errors
      }
    }
    if (this.selectionLayerEl) {
      this.selectionLayerEl.remove();
      this.selectionLayerEl = null;
    }
  }

  private paintSelectionHighlight(doc: Document, range: Range, color?: string): void {
    this.selectionRange = range;

    // Preferred path: CSS Custom Highlight API (zero DOM mutation, auto-reflows with layout)
    const registry = getCssHighlights();
    const HighlightCtor = (globalThis as unknown as { Highlight?: new (...ranges: Range[]) => unknown })
      .Highlight;
    if (registry && typeof HighlightCtor === "function") {
      try {
        registry.set(PREVIEW_SELECTION_HIGHLIGHT_NAME, new HighlightCtor(range));
        return;
      } catch {
        // Fall through to client-rect overlay fallback
      }
    }

    // Fallback path: lightweight client-rect overlay boxes when CSS.highlights isn't available
    if (typeof range.getClientRects !== "function" || !doc.body) return;
    const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
    if (rects.length === 0) return;

    const win = doc.defaultView;
    const scrollX = win?.scrollX ?? 0;
    const scrollY = win?.scrollY ?? 0;
    const layer = doc.createElement("div");
    layer.className = "prozen-preview-selection-layer";
    layer.setAttribute("aria-hidden", "true");
    if (color) {
      layer.style.setProperty("--prozen-preview-cursor-color", color);
    }

    for (const r of rects) {
      const box = doc.createElement("div");
      box.className = "prozen-preview-selection-rect";
      box.style.top = `${Math.round(r.top + scrollY)}px`;
      box.style.left = `${Math.round(r.left + scrollX)}px`;
      box.style.width = `${Math.round(r.width)}px`;
      box.style.height = `${Math.round(r.height)}px`;
      layer.appendChild(box);
    }

    doc.body.appendChild(layer);
    this.selectionLayerEl = layer;
  }

  public clear(): void {
    this.clearSelectionHighlight();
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

    // Mirror non-collapsed range selections onto the rendered preview
    if (snapshot.anchor !== snapshot.head) {
      const selFrom = Math.min(snapshot.anchor, snapshot.head);
      const selTo = Math.max(snapshot.anchor, snapshot.head);
      const fromPlacement = resolvePreviewCursorPlacement(
        previewRoot,
        { ...snapshot, anchor: selFrom, head: selFrom },
        { allowBareR: options?.allowBareR },
      );
      const toPlacement = resolvePreviewCursorPlacement(
        previewRoot,
        { ...snapshot, anchor: selTo, head: selTo },
        { allowBareR: options?.allowBareR },
      );
      if (fromPlacement && toPlacement) {
        const range = buildOrderedRange(doc, fromPlacement, toPlacement);
        if (range) {
          this.paintSelectionHighlight(doc, range, options?.color);
        }
      }
    }

    return true;
  }
}
