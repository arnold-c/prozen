import MarkdownIt from "markdown-it";
import markdownItAttrs from "markdown-it-attrs";
import markdownItFootnote from "markdown-it-footnote";
import katex from "katex";
import {
  type PreviewManifest,
  MARKERS,
  computeCellHash,
  computeInlineHash,
  isCellHidden,
  makeCellId,
  makeIncludeSlotId,
  makeInlineId,
  parseExecutableFenceLang,
  parseIncludeDirective,
  parseInlineExecutable,
  shortHash,
} from "@prozen/shared";

export interface RenderContext {
  manifest: PreviewManifest;
  file: string;
  /** 1-based starting line of this chunk in `file` */
  lineOffset: number;
  /** Shared across chunks of the same file */
  cellOccurrences: Map<string, number>;
  /** Shared across chunks of the same file for deterministic inline DOM IDs */
  inlineOccurrences?: Map<string, number>;
  /** Known live cell IDs for this file */
  liveCellIds: Set<string>;
  unsyncedCount: number;
  unsyncedReasons?: string[];
}

export interface RenderResult {
  html: string;
  unsyncedCount: number;
  unsyncedReasons: string[];
}

function recordUnsynced(env: RenderContext | undefined, reason: string): void {
  if (!env) return;
  env.unsyncedCount++;
  if (env.unsyncedReasons) {
    env.unsyncedReasons.push(reason);
  }
}

const XREF_PREFIX_RE = /^(fig|tbl|eq|sec|lst|thm|lem|cor|prp|cnj|def|exm|exr)-/;

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function makeCellDomId(file: string, cellId: string): string {
  return `prozen-cell-${shortHash(file, 6)}-${cellId}`;
}

export function makeInlineDomId(file: string, inlineId: string, occurrence: number): string {
  return `prozen-inline-${shortHash(file, 6)}-${inlineId}-${occurrence}`;
}

/**
 * Parse Pandoc/Quarto fenced div attributes:
 *   `{.callout-note title="Note"}` or `{#my-id .cls1 .cls2}` or `callout-tip`
 */
function parseDivAttributes(raw: string): {
  id?: string;
  classes: string[];
  attrs: Record<string, string>;
} {
  const trimmed = raw.trim();
  const classes: string[] = [];
  const attrs: Record<string, string> = {};
  let id: string | undefined;

  if (!trimmed) return { classes, attrs };

  // Bare class name without braces: `::: callout-note`
  if (!trimmed.startsWith("{")) {
    for (const part of trimmed.split(/\s+/)) {
      if (part) classes.push(part.replace(/^\./, ""));
    }
    return { classes, attrs };
  }

  const inner = trimmed.replace(/^\{/, "").replace(/\}$/, "").trim();
  const tokenRe = /([#.]?[a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s}]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(inner)) !== null) {
    const key = match[1]!;
    const val = match[2] ?? match[3] ?? match[4];
    if (val !== undefined) {
      attrs[key] = val;
    } else if (key.startsWith("#")) {
      id = key.slice(1);
    } else if (key.startsWith(".")) {
      classes.push(key.slice(1));
    } else {
      classes.push(key);
    }
  }

  return { id, classes, attrs };
}

/**
 * Pandoc / Quarto fenced divs (`::: {.callout-note}` ... `:::`) with arbitrary nesting.
 */
function quartoFencedDivPlugin(md: MarkdownIt): void {
  md.block.ruler.before("fence", "quarto_fenced_div", (state, startLine, endLine, silent) => {
    const pos = state.bMarks[startLine]! + state.tShift[startLine]!;
    const max = state.eMarks[startLine]!;
    const lineText = state.src.slice(pos, max);

    const openMatch = lineText.match(/^(:{3,})\s*(.*)$/);
    if (!openMatch) return false;

    const colonCount = openMatch[1]!.length;
    const attrStr = openMatch[2]!.trim();
    // Closing fences (`:::`) without attributes cannot open a div
    if (!attrStr) return false;

    // Scan forward for matching closing fence, tracking nested openings
    let nextLine = startLine + 1;
    let depth = 1;
    let foundClose = false;

    while (nextLine < endLine) {
      const lPos = state.bMarks[nextLine]! + state.tShift[nextLine]!;
      const lMax = state.eMarks[nextLine]!;
      const text = state.src.slice(lPos, lMax).trim();

      const m = text.match(/^(:{3,})\s*(.*)$/);
      if (m) {
        const len = m[1]!.length;
        const rest = m[2]!.trim();
        if (rest) {
          depth++;
        } else if (len >= 3) {
          depth--;
          if (depth === 0 && len >= colonCount) {
            foundClose = true;
            break;
          }
          if (depth === 0) {
            foundClose = true;
            break;
          }
        }
      }
      nextLine++;
    }

    if (silent) return true;

    const parsed = parseDivAttributes(attrStr);
    const calloutClass = parsed.classes.find((c) => c.startsWith("callout-"));

    const oldParent = state.parentType;
    const oldLineMax = state.lineMax;
    state.parentType = "container" as unknown as typeof state.parentType;
    state.lineMax = nextLine;

    const openTok = state.push("quarto_div_open", "div", 1);
    openTok.block = true;
    openTok.map = [startLine, foundClose ? nextLine + 1 : nextLine];
    if (parsed.id) openTok.attrSet("id", parsed.id);
    if (calloutClass) {
      openTok.attrSet("class", ["callout", "callout-style-default", ...parsed.classes].join(" "));
      openTok.meta = { calloutTitle: parsed.attrs.title ?? calloutClass.replace("callout-", "") };
    } else if (parsed.classes.length > 0) {
      openTok.attrSet("class", parsed.classes.join(" "));
    }
    for (const [k, v] of Object.entries(parsed.attrs)) {
      if (k !== "title" || !calloutClass) {
        openTok.attrSet(k, v);
      }
    }

    state.md.block.tokenize(state, startLine + 1, nextLine);

    const closeTok = state.push("quarto_div_close", "div", -1);
    closeTok.block = true;

    state.parentType = oldParent;
    state.lineMax = oldLineMax;
    state.line = foundClose ? nextLine + 1 : nextLine;
    return true;
  });

  md.renderer.rules.quarto_div_open = (tokens, idx, _options, _env, self) => {
    const token = tokens[idx]!;
    const attrs = self.renderAttrs(token);
    const calloutTitle = token.meta?.calloutTitle as string | undefined;
    if (calloutTitle) {
      const cap = calloutTitle.charAt(0).toUpperCase() + calloutTitle.slice(1);
      return `<div${attrs}><div class="callout-header"><div class="callout-title-container flex-fill">${escapeHtml(cap)}</div></div><div class="callout-body-container callout-body">\n`;
    }
    return `<div${attrs}>\n`;
  };

  md.renderer.rules.quarto_div_close = (tokens, idx) => {
    // Check matching open token for callout wrapper
    let depth = 0;
    for (let i = idx - 1; i >= 0; i--) {
      if (tokens[i]!.type === "quarto_div_close") depth++;
      else if (tokens[i]!.type === "quarto_div_open") {
        if (depth === 0) {
          if (tokens[i]!.meta?.calloutTitle) {
            return "</div></div>\n";
          }
          break;
        }
        depth--;
      }
    }
    return "</div>\n";
  };
}

/**
 * LaTeX display math (`$$...$$ {#eq-...}`) and inline math (`$...$`) rendered with KaTeX.
 */
function quartoMathPlugin(md: MarkdownIt): void {
  // Display math block rule
  md.block.ruler.before("fence", "math_block", (state, startLine, endLine, silent) => {
    const pos = state.bMarks[startLine]! + state.tShift[startLine]!;
    const max = state.eMarks[startLine]!;
    const firstLine = state.src.slice(pos, max);

    if (!firstLine.startsWith("$$")) return false;

    let content = "";
    let eqLabel: string | undefined;
    let nextLine = startLine;

    // Single-line display math: `$$ E = mc^2 $$ {#eq-emc}`
    const singleLineMatch = firstLine.match(/^\$\$(.+?)\$\$\s*(?:\{#(eq-[a-zA-Z0-9_-]+)\})?\s*$/);
    if (singleLineMatch) {
      content = singleLineMatch[1]!.trim();
      eqLabel = singleLineMatch[2];
      nextLine = startLine + 1;
    } else {
      // Multi-line display math
      const bodyLines: string[] = [];
      const afterOpen = firstLine.slice(2).trim();
      if (afterOpen) bodyLines.push(afterOpen);

      let foundClose = false;
      nextLine = startLine + 1;
      while (nextLine < endLine) {
        const lPos = state.bMarks[nextLine]! + state.tShift[nextLine]!;
        const lMax = state.eMarks[nextLine]!;
        const line = state.src.slice(lPos, lMax);
        const closeMatch = line.match(/^(.*?)\$\$\s*(?:\{#(eq-[a-zA-Z0-9_-]+)\})?\s*$/);
        if (closeMatch) {
          if (closeMatch[1]!.trim()) bodyLines.push(closeMatch[1]!);
          eqLabel = closeMatch[2];
          foundClose = true;
          nextLine++;
          break;
        }
        bodyLines.push(line);
        nextLine++;
      }

      if (!foundClose) {
        // Half-typed unclosed display math: still render gracefully so KaTeX shows hint
        nextLine = endLine;
      }
      content = bodyLines.join("\n").trim();
    }

    if (silent) return true;

    const token = state.push("math_block", "div", 0);
    token.block = true;
    token.content = content;
    token.map = [startLine, nextLine];
    token.meta = { eqLabel };
    state.line = nextLine;
    return true;
  });

  // Inline math rule
  md.inline.ruler.after("escape", "math_inline", (state, silent) => {
    const src = state.src;
    const start = state.pos;
    if (src[start] !== "$") return false;
    if (src[start + 1] === "$") return false; // Leave $$ to display math
    if (start + 1 >= state.posMax || /\s/.test(src[start + 1]!)) return false;

    let pos = start + 1;
    let found = -1;
    while (pos < state.posMax) {
      if (src[pos] === "\\" && pos + 1 < state.posMax) {
        pos += 2;
        continue;
      }
      if (
        src[pos] === "$" &&
        !/\s/.test(src[pos - 1]!) &&
        (pos + 1 >= state.posMax || !/[0-9]/.test(src[pos + 1]!))
      ) {
        found = pos;
        break;
      }
      pos++;
    }

    if (found === -1) return false;
    const content = src.slice(start + 1, found);
    if (!content.trim()) return false;

    if (!silent) {
      const token = state.push("math_inline", "span", 0);
      token.content = content;
    }

    state.pos = found + 1;
    return true;
  });

  md.renderer.rules.math_block = (tokens, idx, _options, env: RenderContext) => {
    const token = tokens[idx]!;
    const eqLabel = token.meta?.eqLabel as string | undefined;
    let tex = token.content;

    if (eqLabel && !/\\tag\{/.test(tex)) {
      const xref = env?.manifest?.xrefs?.[eqLabel];
      if (xref?.number) {
        tex = `${tex} \\tag{${xref.number}}`;
      } else {
        recordUnsynced(env, `unnumbered equation #${eqLabel}`);
        tex = `${tex} \\tag{*}`;
      }
    }

    const lineAttr = token.attrGet(MARKERS.lineAttr);
    const lineHtml = lineAttr ? ` ${MARKERS.lineAttr}="${escapeHtml(lineAttr)}"` : "";
    const rendered = katex.renderToString(tex, {
      displayMode: true,
      throwOnError: false,
      strict: "ignore",
    });

    if (eqLabel) {
      return `<span id="${escapeHtml(eqLabel)}" class="math display"${lineHtml}>${rendered}</span>\n`;
    }
    return `<span class="math display"${lineHtml}>${rendered}</span>\n`;
  };

  md.renderer.rules.math_inline = (tokens, idx) => {
    const tex = tokens[idx]!.content;
    const rendered = katex.renderToString(tex, {
      displayMode: false,
      throwOnError: false,
      strict: "ignore",
    });
    return `<span class="math inline">${rendered}</span>`;
  };
}

/**
 * Quarto cross-references (`@fig-*`, `@tbl-*`, `@eq-*`, `@sec-*`, ...)
 * and Pandoc citations (`[@k1; @k2]`, `[see @k1, p. 4]`, `@k1`, `-@k1`).
 */
function quartoXrefAndCitePlugin(md: MarkdownIt): void {
  // Bracketed citations: [@key1; see @key2, p. 4]
  md.inline.ruler.before("link", "quarto_bracket_cite", (state, silent) => {
    const src = state.src;
    const start = state.pos;
    if (src[start] !== "[") return false;
    // Skip footnote references `[^1]`
    if (src[start + 1] === "^") return false;

    const closeIdx = src.indexOf("]", start + 1);
    if (closeIdx === -1 || closeIdx > state.posMax) return false;
    // Skip markdown links `[text](url)` or reference links `[text][ref]`
    if (src[closeIdx + 1] === "(" || src[closeIdx + 1] === "[") return false;

    const inner = src.slice(start + 1, closeIdx);
    if (!/(?:^|[\s;(])-?@[a-zA-Z0-9_][a-zA-Z0-9_:.#$%&+?<>~/-]*/.test(inner)) {
      return false;
    }

    if (!silent) {
      const token = state.push("quarto_bracket_cite", "span", 0);
      token.content = inner;
    }
    state.pos = closeIdx + 1;
    return true;
  });

  // Bare @id (xrefs or in-text citations)
  md.inline.ruler.before("text", "quarto_bare_ref", (state, silent) => {
    const src = state.src;
    const start = state.pos;
    if (src[start] !== "@" && !(src[start] === "-" && src[start + 1] === "@")) {
      return false;
    }
    // Avoid matching emails like `user@example.com`
    if (start > 0 && /[a-zA-Z0-9_]/.test(src[start - 1]!)) {
      return false;
    }

    const suppressAuthor = src[start] === "-";
    const atPos = suppressAuthor ? start + 1 : start;
    const rest = src.slice(atPos + 1, state.posMax);
    const m = rest.match(/^([a-zA-Z0-9_][a-zA-Z0-9_:-]*[a-zA-Z0-9_]|[a-zA-Z0-9_])/);
    if (!m) return false;

    const key = m[1]!;
    const env = state.env as RenderContext | undefined;
    const isXref = XREF_PREFIX_RE.test(key);
    const isKnownCite = Boolean(env?.manifest?.citations?.[key]);

    if (!isXref && !isKnownCite) {
      return false;
    }

    if (!silent) {
      const token = state.push("quarto_bare_ref", "a", 0);
      token.content = key;
      token.meta = { suppressAuthor, isXref };
    }
    state.pos = atPos + 1 + key.length;
    return true;
  });

  md.renderer.rules.quarto_bracket_cite = (tokens, idx, _options, env: RenderContext) => {
    const inner = tokens[idx]!.content;
    const items = inner.split(";");
    const renderedParts: string[] = [];
    const citeKeys: string[] = [];

    for (const rawItem of items) {
      const m = rawItem.match(/^(.*?)(-?)@([a-zA-Z0-9_][a-zA-Z0-9_:-]*)(.*)$/);
      if (!m) {
        renderedParts.push(escapeHtml(rawItem.trim()));
        continue;
      }
      const prefix = m[1]!.trim();
      const suppressAuthor = m[2] === "-";
      const key = m[3]!;
      const suffix = m[4]!.trim();

      const xref = env?.manifest?.xrefs?.[key];
      if (xref) {
        const label = suppressAuthor && xref.number ? xref.number : xref.label;
        const link = `<a href="${escapeHtml(xref.href)}" class="quarto-xref">${escapeHtml(label)}</a>`;
        renderedParts.push([escapeHtml(prefix), link, escapeHtml(suffix)].filter(Boolean).join(" "));
        continue;
      }

      const cite = env?.manifest?.citations?.[key];
      if (cite) {
        citeKeys.push(key);
        let text = cite.paren;
        if (suppressAuthor) {
          const yr = text.match(/(\d{4}[a-z]?)$/);
          if (yr) text = yr[1]!;
        }
        const link = `<a href="${escapeHtml(cite.href)}" role="doc-biblioref" data-prozen-cite="${escapeHtml(key)}">${escapeHtml(text)}</a>`;
        const joined = [
          prefix ? escapeHtml(prefix) + " " : "",
          link,
          suffix ? (suffix.startsWith(",") ? escapeHtml(suffix) : " " + escapeHtml(suffix)) : "",
        ].join("");
        renderedParts.push(joined);
      } else {
        recordUnsynced(env, `unknown ref @${key}`);
        renderedParts.push(`<span class="prozen-unsynced-xref">[?@${escapeHtml(key)}]</span>`);
      }
    }

    const citesAttr = citeKeys.length > 0 ? ` data-cites="${escapeHtml(citeKeys.join(" "))}"` : "";
    return `<span class="citation"${citesAttr}>(${renderedParts.join("; ")})</span>`;
  };

  md.renderer.rules.quarto_bare_ref = (tokens, idx, _options, env: RenderContext) => {
    const token = tokens[idx]!;
    const key = token.content;
    const { suppressAuthor, isXref } = token.meta as { suppressAuthor: boolean; isXref: boolean };

    if (isXref) {
      const xref = env?.manifest?.xrefs?.[key];
      if (xref) {
        const label = suppressAuthor && xref.number ? xref.number : xref.label;
        return `<a href="${escapeHtml(xref.href)}" class="quarto-xref">${escapeHtml(label)}</a>`;
      }
      recordUnsynced(env, `unresolved xref @${key}`);
      return `<span class="prozen-unsynced-xref">[?@${escapeHtml(key)}]</span>`;
    }

    const cite = env?.manifest?.citations?.[key];
    if (cite) {
      let label = cite.inline;
      if (suppressAuthor) {
        const yr = label.match(/\((\d{4}[a-z]?)\)/);
        if (yr) label = `(${yr[1]})`;
      }
      return `<span class="citation" data-cites="${escapeHtml(key)}"><a href="${escapeHtml(cite.href)}" role="doc-biblioref" data-prozen-cite="${escapeHtml(key)}">${escapeHtml(label)}</a></span>`;
    }

    return `@${escapeHtml(key)}`;
  };
}

/**
 * Pandoc pipe-table captions (`: Caption text {#tbl-id}`) immediately after a table.
 */
function pandocTableCaptionPlugin(md: MarkdownIt): void {
  md.core.ruler.push("pandoc_table_caption", (state) => {
    const tokens = state.tokens;
    for (let i = 0; i < tokens.length - 3; i++) {
      if (
        tokens[i]!.type === "table_close" &&
        tokens[i + 1]!.type === "paragraph_open" &&
        tokens[i + 2]!.type === "inline" &&
        tokens[i + 3]!.type === "paragraph_close"
      ) {
        const inlineTok = tokens[i + 2]!;
        if (!inlineTok.content.startsWith(": ")) continue;

        let capText = inlineTok.content.slice(2).trim();
        let tblId: string | undefined;
        const idMatch = capText.match(/\s*\{#(tbl-[a-zA-Z0-9_-]+)[^}]*\}\s*$/);
        if (idMatch) {
          tblId = idMatch[1];
          capText = capText.slice(0, idMatch.index).trim();
        }

        // Find matching table_open
        let tableOpenIdx = i - 1;
        while (tableOpenIdx >= 0 && tokens[tableOpenIdx]!.type !== "table_open") {
          tableOpenIdx--;
        }
        if (tableOpenIdx >= 0) {
          if (tblId) {
            tokens[tableOpenIdx]!.attrSet("id", tblId);
          }
          const capOpen = new state.Token("caption_open", "caption", 1);
          const capInline = new state.Token("inline", "", 0);
          capInline.content = capText;
          capInline.children = [];
          md.inline.parse(capText, state.md, state.env, capInline.children);
          const capClose = new state.Token("caption_close", "caption", -1);

          // Remove the `: ...` paragraph and insert `<caption>` inside `<table>`
          tokens.splice(i + 1, 3);
          tokens.splice(tableOpenIdx + 1, 0, capOpen, capInline, capClose);
        }
      }
    }
  });
}

/**
 * Annotate top-level block elements with `data-prozen-line` for accurate scroll sync.
 */
function sourceLineMappingPlugin(md: MarkdownIt): void {
  md.core.ruler.push("prozen_line_map", (state) => {
    const env = state.env as RenderContext | undefined;
    const offset = env?.lineOffset ?? 1;
    for (const token of state.tokens) {
      if (token.map && token.nesting >= 0 && token.type !== "inline") {
        const line = offset + token.map[0]!;
        token.attrSet(MARKERS.lineAttr, String(line));
      }
    }
  });
}

/**
 * Preserves `{{< include ... >}}` blocks embedded inside fenced divs (`::: {#fig-...}`)
 * as live cell slots so interactive SVG/diagram includes stay mounted across prose edits.
 */
function quartoEmbeddedIncludePlugin(md: MarkdownIt): void {
  md.block.ruler.before("paragraph", "quarto_embedded_include", (state, startLine, _endLine, silent) => {
    const pos = state.bMarks[startLine]! + state.tShift[startLine]!;
    const max = state.eMarks[startLine]!;
    const lineText = state.src.slice(pos, max);
    const targetPath = parseIncludeDirective(lineText);
    if (!targetPath) return false;

    if (silent) return true;
    const token = state.push("quarto_embedded_include", "div", 0);
    token.block = true;
    token.content = targetPath;
    token.map = [startLine, startLine + 1];
    state.line = startLine + 1;
    return true;
  });

  md.renderer.rules.quarto_embedded_include = (tokens, idx, _options, env: RenderContext) => {
    const token = tokens[idx]!;
    const targetPath = token.content;
    const slotId = makeIncludeSlotId(targetPath);
    const lineAttr = token.attrGet(MARKERS.lineAttr);
    const lineHtml = lineAttr ? ` ${MARKERS.lineAttr}="${escapeHtml(lineAttr)}"` : "";

    if (env?.liveCellIds?.has(slotId)) {
      const domId = makeCellDomId(env.file, slotId);
      return `<div id="${escapeHtml(domId)}" class="prozen-cell-wrapper" ${MARKERS.cellIdAttr}="${escapeHtml(slotId)}" style="display: contents"${lineHtml}></div>\n`;
    }
    recordUnsynced(env, `include: ${targetPath}`);
    return `<div class="prozen-unsynced-cell"${lineHtml}><span class="prozen-unsynced-badge">Include: ${escapeHtml(targetPath)}</span> Run <strong>Re-sync</strong> to refresh</div>\n`;
  };
}

/**
 * Create a configured MarkdownIt instance for fast (~5–15 ms) Quarto prose compilation.
 */
export function createQuartoRenderer(): MarkdownIt {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: true,
  });

  md.use(quartoFencedDivPlugin);
  md.use(quartoEmbeddedIncludePlugin);
  md.use(quartoMathPlugin);
  md.use(quartoXrefAndCitePlugin);
  md.use(markdownItAttrs, {
    leftDelimiter: "{",
    rightDelimiter: "}",
    allowedAttributes: ["id", "class", /^data-.*$/, "width", "height", "style"],
  });
  // Capture executable Quarto fence info AND `{=html}` raw blocks BEFORE markdown-it-attrs strips `{...}`
  md.core.ruler.before("curly_attributes", "prozen_capture_exec_fences", (state) => {
    for (const token of state.tokens) {
      if (token.type === "fence") {
        const trimmed = token.info.trim();
        if (trimmed === "{=html}") {
          token.meta = { ...(token.meta ?? {}), rawHtmlBlock: true };
          token.info = "";
          continue;
        }
        const execLang = parseExecutableFenceLang(token.info);
        if (execLang) {
          token.meta = {
            ...(token.meta ?? {}),
            quartoInfo: token.info,
            quartoLang: execLang,
          };
          // Prevent markdown-it-attrs from parsing `{julia}` as an HTML attribute
          token.info = "";
        }
      }
    }
  });
  md.use(markdownItFootnote);
  md.use(pandocTableCaptionPlugin);
  md.use(sourceLineMappingPlugin);

  // Intercept executable fenced code blocks and raw `{=html}` blocks
  const defaultFence =
    md.renderer.rules.fence ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

  md.renderer.rules.fence = (tokens, idx, options, env: RenderContext, self) => {
    const token = tokens[idx]!;
    if (token.meta?.rawHtmlBlock) {
      return token.content + "\n";
    }
    const rawInfo = (token.meta?.quartoInfo as string | undefined) ?? token.info;
    const execLang = (token.meta?.quartoLang as string | undefined) ?? parseExecutableFenceLang(rawInfo);
    if (!execLang) {
      return defaultFence(tokens, idx, options, env, self);
    }

    const hidden = isCellHidden(rawInfo, token.content);
    const hash = computeCellHash(rawInfo, token.content);
    const occ = env.cellOccurrences.get(hash) ?? 0;
    env.cellOccurrences.set(hash, occ + 1);

    if (hidden) {
      return "";
    }

    const cellId = makeCellId(hash, occ);
    const lineAttr = token.attrGet(MARKERS.lineAttr);
    const lineHtml = lineAttr ? ` ${MARKERS.lineAttr}="${escapeHtml(lineAttr)}"` : "";

    if (env.liveCellIds.has(cellId)) {
      const domId = makeCellDomId(env.file, cellId);
      return `<div id="${escapeHtml(domId)}" class="prozen-cell-wrapper" ${MARKERS.cellIdAttr}="${escapeHtml(cellId)}" style="display: contents"${lineHtml}></div>\n`;
    }

    recordUnsynced(env, `modified/new {${execLang}} cell`);
    return `<div class="prozen-unsynced-cell"${lineHtml}><span class="prozen-unsynced-badge">Modified/new {${escapeHtml(execLang)}} cell</span> Run <strong>Re-sync</strong> to evaluate</div>\n`;
  };

  // Intercept inline executable code expressions
  const defaultCodeInline =
    md.renderer.rules.code_inline ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));

  md.renderer.rules.code_inline = (tokens, idx, options, env: RenderContext, self) => {
    const token = tokens[idx]!;
    const allowBareR = Boolean(env?.manifest?.knitrInlineR) && token.markup === "`";
    const parsed = parseInlineExecutable(token.content, { allowBareR });
    if (!parsed) {
      return defaultCodeInline(tokens, idx, options, env, self);
    }

    const hash = computeInlineHash(parsed.lang, parsed.expr);
    const inlineId = makeInlineId(hash);
    const cached = env?.manifest?.inlines?.[inlineId];

    if (cached) {
      const occurrences = (env.inlineOccurrences ??= new Map<string, number>());
      const occ = occurrences.get(inlineId) ?? 0;
      occurrences.set(inlineId, occ + 1);
      const domId = makeInlineDomId(env.file, inlineId, occ);
      return `<span id="${escapeHtml(domId)}" class="${MARKERS.inlineClass}" ${MARKERS.inlineHashAttr}="${escapeHtml(inlineId)}">${cached.html}</span>`;
    }

    recordUnsynced(env, `inline {${parsed.lang}} ${parsed.expr}`);
    return `<span class="prozen-unsynced-inline" title="Run Re-sync to evaluate">[unsynced: ${escapeHtml(parsed.expr)}]</span>`;
  };

  return md;
}

export function renderQuartoChunk(
  md: MarkdownIt,
  markdownChunk: string,
  ctx: RenderContext,
): RenderResult {
  const before = ctx.unsyncedCount;
  const reasons = (ctx.unsyncedReasons ??= []);
  const beforeLen = reasons.length;
  const html = md.render(markdownChunk, ctx);
  return {
    html,
    unsyncedCount: ctx.unsyncedCount - before,
    unsyncedReasons: reasons.slice(beforeLen),
  };
}
