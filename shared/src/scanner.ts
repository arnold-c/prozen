import { shortHash } from "./sha256.ts";

/**
 * Deterministic, engine-agnostic Quarto (.qmd) scanner and normalizer.
 * Both Pass 1 (CLI shadow instrumentation) and Pass 2+ (browser incremental compiler)
 * use these exact rules so cell IDs, inline hashes, and region splits match 100%.
 */

export interface FrontmatterSpan {
  /** Raw YAML content (excluding the --- delimiters) */
  yaml: string;
  /** 0-based line index of the opening --- */
  startLine: number;
  /** 0-based line index of the closing --- or ... (inclusive) */
  endLine: number;
  /** Character offset right after the closing delimiter line (and its newline) */
  bodyOffset: number;
}

export interface IncludeChunkProse {
  type: "prose";
  /** 0-based index among prose chunks in this file */
  chunkIndex: number;
  content: string;
  /** 1-based inclusive line numbers in original file */
  startLine: number;
  endLine: number;
}

export interface IncludeChunkDirective {
  type: "include";
  targetPath: string;
  /** 1-based line number in original file */
  line: number;
}

export type FileChunk = IncludeChunkProse | IncludeChunkDirective;

export interface ExecutableCellMatch {
  lang: string;
  info: string;
  body: string;
  /** 1-based line numbers */
  startLine: number;
  endLine: number;
  /** True when cell has `#| include: false` or knitr `include=FALSE` */
  hidden: boolean;
  hash: string;
  occurrence: number;
  cellId: string;
}

export interface InlineCodeMatch {
  lang: string;
  expr: string;
  /** Character range inside the scanned text */
  start: number;
  end: number;
  raw: string;
  hash: string;
  inlineId: string;
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/**
 * Compute a deterministic region ID for a file's prose chunk.
 * relFile should be a POSIX-normalized relative path from docDir (e.g., "sections/_results.qmd").
 */
export function makeRegionId(relFile: string, chunkIndex: number): string {
  const fileKey = shortHash(relFile.replace(/\\/g, "/"), 8);
  return `r_${fileKey}_${chunkIndex}`;
}

/**
 * Compute normalized source string for an executable code block.
 * Fence length (``` vs ````) and trailing newlines do not alter the hash.
 */
export function normalizeCellSource(info: string, body: string): string {
  const normInfo = info.trim();
  const normBody = normalizeLineEndings(body).replace(/\n+$/, "");
  return `${normInfo}\n${normBody}`;
}

export function computeCellHash(info: string, body: string): string {
  return shortHash(normalizeCellSource(info, body), 12);
}

export function makeCellId(hash: string, occurrence: number): string {
  return `c_${hash}_${occurrence}`;
}

/**
 * Compute normalized source string for an inline executable code expression.
 */
export function normalizeInlineSource(lang: string, expr: string): string {
  return `${lang.trim().toLowerCase()} ${expr.trim()}`;
}

export function computeInlineHash(lang: string, expr: string): string {
  return shortHash(normalizeInlineSource(lang, expr), 12);
}

export function makeInlineId(hash: string): string {
  return `i_${hash}`;
}

/**
 * Compute a deterministic cell-slot ID for a `{{< include ... >}}` embedded
 * inside an open fenced div (`::: {#fig-...}` ... `:::`).
 */
export function makeIncludeSlotId(targetPath: string): string {
  return `inc_${shortHash(targetPath.trim(), 12)}`;
}

/**
 * Parse YAML frontmatter at the top of a Quarto file, if present.
 */
export function parseFrontmatterSpan(rawText: string): FrontmatterSpan | null {
  const text = normalizeLineEndings(rawText);
  if (!text.startsWith("---\n") && text !== "---") {
    return null;
  }

  const lines = text.split("\n");
  let offset = lines[0]!.length + 1;
  const yamlLines: string[] = [];

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line === "---" || line === "...") {
      const bodyOffset = Math.min(offset + line.length + 1, text.length);
      return {
        yaml: yamlLines.join("\n"),
        startLine: 0,
        endLine: i,
        bodyOffset,
      };
    }
    yamlLines.push(line);
    offset += line.length + 1;
  }

  return null;
}

/**
 * Parse a fenced code block opening line.
 * Returns null if the line does not start a fenced code block.
 */
export function parseFenceOpen(line: string): {
  fenceChar: "`" | "~";
  fenceLen: number;
  info: string;
} | null {
  const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const fence = m[1]!;
  const info = m[2]!.trim();
  // CommonMark rule: backtick info strings cannot contain backticks
  if (fence[0] === "`" && info.includes("`")) {
    return null;
  }
  return {
    fenceChar: fence[0] as "`" | "~",
    fenceLen: fence.length,
    info,
  };
}

export function isFenceClose(line: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  const re = fenceChar === "`" ? /^ {0,3}(`{3,})\s*$/ : /^ {0,3}(~{3,})\s*$/;
  const m = line.match(re);
  return m !== null && m[1]!.length >= fenceLen;
}

/**
 * Detect whether a fence info string represents an executable Quarto code cell.
 * Examples that match: `{julia}`, `{python}`, `{r, echo=FALSE}`, `{ojs}`, `{r label, fig.cap="..."}`.
 * Examples that do NOT match: `{{julia}}`, `{.julia}`, `{#id .python}`, `{=html}`, `julia`.
 */
export function parseExecutableFenceLang(info: string): string | null {
  const trimmed = info.trim();
  if (!trimmed.startsWith("{") || trimmed.startsWith("{{")) {
    return null;
  }
  const m = trimmed.match(/^\{\s*([a-zA-Z][a-zA-Z0-9_-]*)(?:[\s,}].*)?\}$/);
  if (!m) return null;
  return m[1]!;
}

/**
 * Detect whether an executable cell is hidden (`#| include: false`, OJS `//| include: false`,
 * Mermaid `%%| include: false`, or knitr `include=FALSE` / `include=F`).
 */
export function isCellHidden(info: string, body: string): boolean {
  // Check knitr-style chunk header option: {r, include=FALSE}, {r include = false}, {r, include=F}
  if (/\binclude\s*=\s*(?:FALSE|false|F)\b/.test(info)) {
    return true;
  }

  // Check Quarto YAML cell options at the top of the cell body
  const lines = normalizeLineEndings(body).split("\n");
  for (const line of lines) {
    if (line.trim() === "") continue;
    const optMatch = line.match(/^\s*(?:#|\/\/|--|%%?)\|\s*(.*)$/);
    if (!optMatch) {
      // First non-option code line reached
      break;
    }
    const opt = optMatch[1]!.trim();
    if (/^include\s*:\s*false(?:\s*(?:(?:#|\/\/).*)?)?$/i.test(opt)) {
      return true;
    }
  }
  return false;
}

/**
 * Match a standalone Quarto `{{< include path >}}` directive line.
 */
export function parseIncludeDirective(line: string): string | null {
  const m = line.match(/^\s*\{\{<\s*include\s+(?:"([^"]+)"|'([^']+)'|([^\s>]+))\s*>\}\}\s*$/);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3] ?? "").trim() || null;
}

export function parseAtxHeadingLevel(line: string): number | null {
  const m = line.match(/^ {0,3}(#{1,6})(?:[ \t]|$)/);
  return m ? m[1]!.length : null;
}

/**
 * Split a Quarto file (after optional YAML frontmatter) into contiguous prose chunks
 * and `{{< include >}}` directives, respecting fenced code blocks and fenced divs.
 *
 * Also splits prose chunks at ATX heading boundaries when a chunk would otherwise
 * straddle a Pandoc `--section-divs` boundary (e.g. continuation prose after an
 * include followed by a `##` heading, a higher-level heading after a lower-level one,
 * or headings inside a file containing top-level includes).
 */
export function splitByIncludes(rawText: string, stripFrontmatter = true): {
  frontmatter: FrontmatterSpan | null;
  chunks: FileChunk[];
} {
  const text = normalizeLineEndings(rawText);
  const frontmatter = stripFrontmatter ? parseFrontmatterSpan(text) : null;
  const lines = text.split("\n");

  const startIdx = frontmatter ? frontmatter.endLine + 1 : 0;

  // Quick pre-scan: does this file contain any top-level `{{< include >}}` (outside fences/divs)?
  let hasTopLevelInclude = false;
  {
    let preFence: { fenceChar: "`" | "~"; fenceLen: number } | null = null;
    let preDivDepth = 0;
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i]!;
      if (preFence) {
        if (isFenceClose(line, preFence.fenceChar, preFence.fenceLen)) preFence = null;
        continue;
      }
      const fo = parseFenceOpen(line);
      if (fo) {
        preFence = { fenceChar: fo.fenceChar, fenceLen: fo.fenceLen };
        continue;
      }
      const dm = line.match(/^ {0,3}(:{3,})\s*(.*)$/);
      if (dm) {
        if (dm[2]!.trim().length > 0) preDivDepth++;
        else if (preDivDepth > 0) preDivDepth--;
        continue;
      }
      if (preDivDepth === 0 && parseIncludeDirective(line) !== null) {
        hasTopLevelInclude = true;
        break;
      }
    }
  }

  const chunks: FileChunk[] = [];
  let currentLines: string[] = [];
  let currentStartLine = startIdx + 1; // 1-based
  let chunkIndex = 0;
  // null = no non-blank content yet; Infinity = started with non-heading prose; 1..6 = opening heading level
  let chunkHeadingLevel: number | null = null;

  let activeFence: { fenceChar: "`" | "~"; fenceLen: number } | null = null;
  let divDepth = 0;

  const flushProse = (endLine1Based: number) => {
    const content = currentLines.join("\n");
    if (content.trim().length > 0) {
      chunks.push({
        type: "prose",
        chunkIndex: chunkIndex++,
        content,
        startLine: currentStartLine,
        endLine: endLine1Based,
      });
    }
    currentLines = [];
    chunkHeadingLevel = null;
  };

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;

    if (activeFence) {
      currentLines.push(line);
      if (isFenceClose(line, activeFence.fenceChar, activeFence.fenceLen)) {
        activeFence = null;
      }
      continue;
    }

    const fenceOpen = parseFenceOpen(line);
    if (fenceOpen) {
      if (currentLines.length === 0) currentStartLine = i + 1;
      if (chunkHeadingLevel === null) chunkHeadingLevel = Infinity;
      activeFence = { fenceChar: fenceOpen.fenceChar, fenceLen: fenceOpen.fenceLen };
      currentLines.push(line);
      continue;
    }

    // Track Pandoc/Quarto fenced divs (`::: {.class}` ... `:::`) so includes nested
    // inside an open div don't split the region mid-div.
    const divMatch = line.match(/^ {0,3}(:{3,})\s*(.*)$/);
    if (divMatch) {
      if (divMatch[2]!.trim().length > 0) {
        divDepth++;
      } else if (divDepth > 0) {
        divDepth--;
      }
      if (currentLines.length === 0) {
        currentStartLine = i + 1;
      }
      if (chunkHeadingLevel === null) chunkHeadingLevel = Infinity;
      currentLines.push(line);
      continue;
    }

    const includeTarget = divDepth === 0 ? parseIncludeDirective(line) : null;
    if (includeTarget !== null) {
      flushProse(i); // line before include (1-based)
      chunks.push({
        type: "include",
        targetPath: includeTarget,
        line: i + 1,
      });
      currentStartLine = i + 2; // next line (1-based)
      continue;
    }

    if (divDepth === 0) {
      const headingLevel = parseAtxHeadingLevel(line);
      if (headingLevel !== null) {
        if (chunkHeadingLevel === null) {
          currentStartLine = i + 1;
          chunkHeadingLevel = headingLevel;
        } else if (
          hasTopLevelInclude ||
          chunkHeadingLevel === Infinity ||
          headingLevel < chunkHeadingLevel
        ) {
          flushProse(i);
          currentStartLine = i + 1;
          chunkHeadingLevel = headingLevel;
        }
        currentLines.push(line);
        continue;
      }
    }

    if (currentLines.length === 0) {
      currentStartLine = i + 1;
    }
    if (line.trim().length > 0 && chunkHeadingLevel === null) {
      chunkHeadingLevel = Infinity;
    }
    currentLines.push(line);
  }

  flushProse(lines.length);

  // If the entire file had no non-empty prose and no includes, keep a single empty prose chunk
  // so empty included files still get a patchable region.
  if (chunks.length === 0) {
    chunks.push({
      type: "prose",
      chunkIndex: 0,
      content: "",
      startLine: startIdx + 1,
      endLine: Math.max(startIdx + 1, lines.length),
    });
  }

  return { frontmatter, chunks };
}

export interface ParseInlineOptions {
  /** Also recognize classic knitr inline R syntax: `` `r expr` `` (without curly braces). */
  allowBareR?: boolean;
}

/**
 * Parse an inline executable code span body: `{lang} expr` (or `r expr` when `allowBareR` is true).
 * Rejects `{{lang}} expr`, `{.lang} expr`, `{=html} ...`, or empty expressions.
 */
export function parseInlineExecutable(
  spanBody: string,
  options?: ParseInlineOptions,
): { lang: string; expr: string } | null {
  if (spanBody.startsWith("{")) {
    if (spanBody.startsWith("{{")) {
      return null;
    }
    const m = spanBody.match(/^\{([a-zA-Z][a-zA-Z0-9_-]*)\}\s+([\s\S]+)$/);
    if (!m) return null;
    const lang = m[1]!;
    const expr = m[2]!.trim();
    if (!expr) return null;
    return { lang, expr };
  }

  if (options?.allowBareR) {
    const m = spanBody.match(/^r\s+([\s\S]+)$/);
    if (!m) return null;
    const expr = m[1]!.trim();
    if (!expr) return null;
    return { lang: "r", expr };
  }

  return null;
}

/**
 * Scan prose text (outside fenced code blocks and frontmatter) for inline executable
 * code expressions `` `{lang} expr` `` (and `` `r expr` `` when `options.allowBareR` is true),
 * safely skipping:
 * - display math `$$...$$`
 * - inline math `$...$`
 * - HTML comments `<!-- ... -->`
 * - HTML tags `<tag ...>`
 * - escaped backticks `\`
 * - non-executable code spans
 */
export function scanInlineExecutions(
  text: string,
  options?: ParseInlineOptions,
): InlineCodeMatch[] {
  const matches: InlineCodeMatch[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i]!;

    // Backslash escape
    if (ch === "\\" && i + 1 < len) {
      i += 2;
      continue;
    }

    // HTML comment <!-- ... -->
    if (ch === "<" && text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    // HTML tag <tag ...> (avoid skipping lone `<` in prose comparisons like `x < 5`)
    if (ch === "<" && i + 1 < len && /[a-zA-Z/!]/.test(text[i + 1]!)) {
      let j = i + 1;
      let quote: string | null = null;
      let foundClose = false;
      while (j < len) {
        const c = text[j]!;
        if (quote) {
          if (c === quote) quote = null;
        } else if (c === '"' || c === "'") {
          quote = c;
        } else if (c === ">") {
          foundClose = true;
          j++;
          break;
        } else if (c === "\n" && j - i > 500) {
          break;
        }
        j++;
      }
      if (foundClose) {
        i = j;
        continue;
      }
    }

    // Display math $$...$$
    if (ch === "$" && text[i + 1] === "$") {
      let j = i + 2;
      while (j < len) {
        if (text[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (text[j] === "$" && text[j + 1] === "$") {
          j += 2;
          break;
        }
        j++;
      }
      i = j;
      continue;
    }

    // Inline math $...$ (Pandoc rules: opening $ not followed by whitespace; closing $ not preceded by whitespace and not followed by digit)
    if (ch === "$" && i + 1 < len && !/\s/.test(text[i + 1]!)) {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        if (text[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (text[j] === "\n" && text[j + 1] === "\n") {
          // Blank line aborts inline math
          break;
        }
        if (
          text[j] === "$" &&
          !/\s/.test(text[j - 1]!) &&
          (j + 1 >= len || !/[0-9]/.test(text[j + 1]!))
        ) {
          j++;
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        i = j;
        continue;
      }
    }

    // Backtick code span
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < len && text[i + tickLen] === "`") {
        tickLen++;
      }
      const openTicks = "`".repeat(tickLen);
      let j = i + tickLen;
      let closeIdx = -1;
      while (j < len) {
        if (text[j] === "\n" && text[j + 1] === "\n") {
          // CommonMark: code spans cannot cross blank lines
          break;
        }
        if (text[j] === "`") {
          let runLen = 1;
          while (j + runLen < len && text[j + runLen] === "`") {
            runLen++;
          }
          if (runLen === tickLen) {
            closeIdx = j;
            break;
          }
          j += runLen;
        } else {
          j++;
        }
      }

      if (closeIdx !== -1) {
        let body = text.slice(i + tickLen, closeIdx);
        // CommonMark code span stripping: if starts and ends with space and not all spaces
        if (body.length >= 2 && body.startsWith(" ") && body.endsWith(" ") && /[^ ]/.test(body)) {
          body = body.slice(1, -1);
        }
        const parsed = parseInlineExecutable(body, {
          // Classic knitr `` `r expr` `` only executes with single backticks;
          // multi-backtick spans (e.g. `` ``r expr`` ``) remain literal code.
          allowBareR: Boolean(options?.allowBareR) && tickLen === 1,
        });
        if (parsed) {
          const hash = computeInlineHash(parsed.lang, parsed.expr);
          matches.push({
            lang: parsed.lang,
            expr: parsed.expr,
            start: i,
            end: closeIdx + tickLen,
            raw: text.slice(i, closeIdx + tickLen),
            hash,
            inlineId: makeInlineId(hash),
          });
        }
        i = closeIdx + tickLen;
        continue;
      } else {
        i += tickLen;
        continue;
      }
    }

    i++;
  }

  return matches;
}

/**
 * Scan a full `.qmd` file for executable fenced cells and inline executable expressions.
 * Occurrence counts for duplicate cells are scoped to this file so Pass 1 and Pass 2+
 * always agree.
 */
export function scanQuartoDocument(
  rawText: string,
  stripFrontmatter = true,
  inlineOptions?: ParseInlineOptions,
): {
  frontmatter: FrontmatterSpan | null;
  cells: ExecutableCellMatch[];
  inlines: InlineCodeMatch[];
} {
  const text = normalizeLineEndings(rawText);
  const frontmatter = stripFrontmatter ? parseFrontmatterSpan(text) : null;
  const lines = text.split("\n");
  const startIdx = frontmatter ? frontmatter.endLine + 1 : 0;

  const cells: ExecutableCellMatch[] = [];
  const inlines: InlineCodeMatch[] = [];
  const occurrences = new Map<string, number>();

  let proseBuffer: string[] = [];
  let proseOffset = 0;

  // Compute starting character offset for startIdx
  for (let k = 0; k < startIdx; k++) {
    proseOffset += lines[k]!.length + 1;
  }
  let currentProseStartOffset = proseOffset;

  const flushProseForInlines = () => {
    if (proseBuffer.length === 0) return;
    const proseText = proseBuffer.join("\n");
    const found = scanInlineExecutions(proseText, inlineOptions);
    for (const m of found) {
      inlines.push({
        ...m,
        start: currentProseStartOffset + m.start,
        end: currentProseStartOffset + m.end,
      });
    }
    proseBuffer = [];
  };

  let i = startIdx;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = parseFenceOpen(line);

    if (fence) {
      flushProseForInlines();
      const startLine = i + 1;
      const bodyLines: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        if (isFenceClose(lines[j]!, fence.fenceChar, fence.fenceLen)) {
          closed = true;
          break;
        }
        bodyLines.push(lines[j]!);
        j++;
      }

      const endLine = closed ? j + 1 : lines.length;
      const execLang = parseExecutableFenceLang(fence.info);
      if (execLang) {
        const body = bodyLines.join("\n");
        const hidden = isCellHidden(fence.info, body);
        const hash = computeCellHash(fence.info, body);
        const occ = occurrences.get(hash) ?? 0;
        occurrences.set(hash, occ + 1);
        cells.push({
          lang: execLang,
          info: fence.info,
          body,
          startLine,
          endLine,
          hidden,
          hash,
          occurrence: occ,
          cellId: makeCellId(hash, occ),
        });
      }

      // Advance offset past the fenced block
      for (let k = i; k < (closed ? j + 1 : lines.length); k++) {
        proseOffset += lines[k]!.length + 1;
      }
      currentProseStartOffset = proseOffset;
      i = closed ? j + 1 : lines.length;
      continue;
    }

    if (proseBuffer.length === 0) {
      currentProseStartOffset = proseOffset;
    }
    proseBuffer.push(line);
    proseOffset += line.length + 1;
    i++;
  }

  flushProseForInlines();

  return { frontmatter, cells, inlines };
}
