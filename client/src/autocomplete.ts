import {
  type Completion,
  CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import {
  type PreviewManifest,
  type XrefInfo,
  type Y,
  getFilesMap,
  isFenceClose,
  normalizeLineEndings,
  parseExecutableFenceLang,
  parseFenceOpen,
  splitByIncludes,
} from "@prozen/shared";

const XREF_PREFIX_RE = /^(fig|tbl|eq|sec|lst|thm|lem|cor|prp|cnj|def|exm|exr)-/;

const IGNORED_ANCHOR_ID_RE =
  /^(?:quarto-|prozen-|toc-|TOC$|title-block-header$|refs$|ref-|fn\d+$|fnref\d+$|cb\d+|footnotes$|navbar$|site_libs|quarto-content$)/;

const SKIPPED_HTML_TAGS = new Set(["script", "style", "svg", "link", "meta"]);

export interface LiveXrefTarget {
  id: string;
  type: XrefInfo["type"];
  title?: string;
  file: string;
}

export interface LiveAnchorTarget {
  id: string;
  label?: string;
  tag?: string;
  file: string;
}

export interface LiveFootnoteTarget {
  id: string;
  preview: string;
  file: string;
}

export interface ScannedFileTargets {
  xrefs: Map<string, LiveXrefTarget>;
  anchors: Map<string, LiveAnchorTarget>;
  footnotes: Map<string, LiveFootnoteTarget>;
}

function truncateText(raw: string | undefined, maxLen = 72): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function stripHtmlToText(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function inferXrefType(id: string): XrefInfo["type"] {
  const m = XREF_PREFIX_RE.exec(id);
  return m ? (m[1] as XrefInfo["type"]) : "other";
}

function parseAttrIdAndTitle(attrBody: string): { id?: string; title?: string } {
  let id: string | undefined;
  let title: string | undefined;
  const idMatch = /(?:^|\s)#([a-zA-Z0-9_.:-]+)/.exec(attrBody);
  if (idMatch) id = idMatch[1];
  const titleMatch = /\btitle=(?:"([^"]*)"|'([^']*)')/.exec(attrBody);
  if (titleMatch) title = titleMatch[1] ?? titleMatch[2];
  return { id, title };
}

function stripInlineCodeSpans(line: string): string {
  return line.replace(/(`+)([\s\S]*?)\1/g, " ");
}

/**
 * Return true if `col` in `lineText` lies inside an unclosed inline backtick code span.
 */
export function isInsideInlineCode(lineText: string, col: number): boolean {
  let inCode = false;
  let fenceLen = 0;
  let i = 0;
  while (i < col && i < lineText.length) {
    if (lineText[i] === "`") {
      let run = 0;
      while (i < col && i < lineText.length && lineText[i] === "`") {
        run++;
        i++;
      }
      if (!inCode) {
        inCode = true;
        fenceLen = run;
      } else if (run === fenceLen) {
        inCode = false;
        fenceLen = 0;
      }
      continue;
    }
    i++;
  }
  return inCode;
}

/**
 * Scan a single `.qmd` file's raw Markdown for cross-reference IDs, custom HTML/Pandoc
 * anchors (`id=*`, `{#...}`), executable cell `#| label:` targets, and footnote definitions.
 */
export function scanMarkdownFileTargets(file: string, rawContent: string): ScannedFileTargets {
  const xrefs = new Map<string, LiveXrefTarget>();
  const anchors = new Map<string, LiveAnchorTarget>();
  const footnotes = new Map<string, LiveFootnoteTarget>();

  const norm = normalizeLineEndings(rawContent);
  const { frontmatter } = splitByIncludes(norm, true);
  const lines = norm.split("\n");
  const startIdx = frontmatter ? frontmatter.endLine + 1 : 0;

  let activeFence: {
    fenceChar: "`" | "~";
    fenceLen: number;
    executable: boolean;
    cellLabel?: string;
    cellCaption?: string;
  } | null = null;

  const recordTarget = (id: string, title?: string, tag?: string) => {
    if (!id || IGNORED_ANCHOR_ID_RE.test(id)) return;
    const xrefType = inferXrefType(id);
    if (xrefType !== "other") {
      if (!xrefs.has(id)) {
        xrefs.set(id, { id, type: xrefType, title: truncateText(title), file });
      }
    } else if (!anchors.has(id)) {
      anchors.set(id, { id, label: truncateText(title), tag, file });
    }
  };

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;

    if (activeFence) {
      if (isFenceClose(line, activeFence.fenceChar, activeFence.fenceLen)) {
        if (activeFence.executable && activeFence.cellLabel) {
          recordTarget(activeFence.cellLabel, activeFence.cellCaption, "cell");
        }
        activeFence = null;
      } else if (activeFence.executable) {
        const labelMatch = /^\s*#\|\s*label:\s*([a-zA-Z0-9_.:-]+)\s*$/.exec(line);
        if (labelMatch) {
          activeFence.cellLabel = labelMatch[1];
        }
        const capMatch = /^\s*#\|\s*(?:fig-cap|tbl-cap|lst-cap):\s*["']?(.+?)["']?\s*$/.exec(line);
        if (capMatch && !activeFence.cellCaption) {
          activeFence.cellCaption = capMatch[1];
        }
      }
      continue;
    }

    const fence = parseFenceOpen(line);
    if (fence) {
      activeFence = {
        fenceChar: fence.fenceChar,
        fenceLen: fence.fenceLen,
        executable: Boolean(parseExecutableFenceLang(fence.info)),
      };
      continue;
    }

    // 1. Footnote definition: `[^fn-id]: Footnote body...`
    const fnMatch = /^\[\^([^\s\]]+)\]:\s*(.*)$/.exec(line);
    if (fnMatch) {
      const fnId = fnMatch[1]!;
      let body = fnMatch[2]!.trim();
      // If definition text starts on the indented next line, grab it for the preview
      if (!body && i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!)) {
        body = lines[i + 1]!.trim();
      }
      if (!footnotes.has(fnId)) {
        footnotes.set(fnId, {
          id: fnId,
          preview: truncateText(body, 64) ?? "",
          file,
        });
      }
      continue;
    }

    // 2. ATX heading with attributes: `## Methods {#sec-methods}` or `## Notes {#custom-notes}`
    const headingMatch = /^(#{1,6})\s+(.+?)\s*\{([^}]*)\}\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const headingText = headingMatch[2]!.trim();
      const { id } = parseAttrIdAndTitle(headingMatch[3]!);
      if (id) {
        recordTarget(id, headingText, `h${level}`);
      }
      continue;
    }

    // 3. Fenced div opening with attributes: `::: {#fig-flow}` or `::: {#custom-box title="Box"}`
    const divMatch = /^:{3,}\s*\{([^}]*)\}\s*$/.exec(line.trim());
    if (divMatch) {
      const { id, title } = parseAttrIdAndTitle(divMatch[1]!);
      if (id) {
        recordTarget(id, title, "div");
      }
      continue;
    }

    // 4. Display math equation label: `$$ ... $$ {#eq-foo}` or closing `$$ {#eq-foo}`
    const eqMatch = /\$\$\s*\{#(eq-[a-zA-Z0-9_-]+)[^}]*\}\s*$/.exec(line);
    if (eqMatch) {
      recordTarget(eqMatch[1]!, undefined, "eq");
    }

    // 5. Pipe table caption: `: Caption text {#tbl-summary}`
    const tblMatch = /^:\s+(.+?)\s*\{#(tbl-[a-zA-Z0-9_-]+)[^}]*\}\s*$/.exec(line);
    if (tblMatch) {
      recordTarget(tblMatch[2]!, tblMatch[1]!, "table");
    }

    const stripped = stripInlineCodeSpans(line);

    // 6. Bracketed spans with `#id`: `[highlighted text]{#my-anchor}`
    const spanRe = /\[([^\]]*)\]\{([^}]*)\}/g;
    let sm: RegExpExecArray | null;
    while ((sm = spanRe.exec(stripped)) !== null) {
      const { id } = parseAttrIdAndTitle(sm[2]!);
      if (id) {
        recordTarget(id, sm[1]!, "span");
      }
    }

    // 7. Raw HTML tags with `id="..."` or `id='...'`
    const htmlIdRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\bid=(?:"([^"]+)"|'([^']+)')[^>]*>([^<]*)/g;
    let hm: RegExpExecArray | null;
    while ((hm = htmlIdRe.exec(stripped)) !== null) {
      const tag = hm[1]!.toLowerCase();
      if (SKIPPED_HTML_TAGS.has(tag)) continue;
      const id = (hm[2] ?? hm[3] ?? "").trim();
      if (!id) continue;
      recordTarget(id, hm[4], tag);
    }
  }

  return { xrefs, anchors, footnotes };
}

interface MergedXrefEntry {
  id: string;
  type: XrefInfo["type"];
  label: string;
  title?: string;
  file?: string;
  unsynced: boolean;
}

interface MergedAnchorEntry {
  id: string;
  label?: string;
  tag?: string;
  file?: string;
  isXref: boolean;
}

function formatCrossFileSuffix(sourceFile: string | undefined, currentFile: string): string {
  if (!sourceFile || sourceFile === currentFile) return "";
  return sourceFile;
}

/**
 * Per-document incremental index combining Pass-1 `PreviewManifest` data with a live,
 * per-file cached scan across every `.qmd` file in `Y.Doc`'s `files` map (root + includes).
 */
export class DocumentCompletionIndex {
  private readonly fileCache = new Map<string, { text: string; scanned: ScannedFileTargets }>();

  constructor(
    private readonly doc: Y.Doc,
    private readonly getManifest: () => PreviewManifest | null,
  ) {}

  private scanAllLiveFiles(): ScannedFileTargets[] {
    const filesMap = getFilesMap(this.doc);
    const activeFiles = new Set<string>();
    const results: ScannedFileTargets[] = [];

    for (const [file, yText] of filesMap.entries()) {
      activeFiles.add(file);
      const text = yText.toString();
      const cached = this.fileCache.get(file);
      if (cached && cached.text === text) {
        results.push(cached.scanned);
      } else {
        const scanned = scanMarkdownFileTargets(file, text);
        this.fileCache.set(file, { text, scanned });
        results.push(scanned);
      }
    }

    for (const cachedFile of Array.from(this.fileCache.keys())) {
      if (!activeFiles.has(cachedFile)) {
        this.fileCache.delete(cachedFile);
      }
    }

    return results;
  }

  public getMergedXrefs(): MergedXrefEntry[] {
    const manifest = this.getManifest();
    const byId = new Map<string, MergedXrefEntry>();

    if (manifest) {
      for (const xref of Object.values(manifest.xrefs)) {
        byId.set(xref.id, {
          id: xref.id,
          type: xref.type,
          label: xref.label,
          title: xref.title,
          file: xref.file,
          unsynced: false,
        });
      }
    }

    for (const scanned of this.scanAllLiveFiles()) {
      for (const live of scanned.xrefs.values()) {
        const existing = byId.get(live.id);
        if (existing) {
          if (!existing.title && live.title) existing.title = live.title;
          if (!existing.file && live.file) existing.file = live.file;
        } else {
          byId.set(live.id, {
            id: live.id,
            type: live.type,
            label: live.title || live.type,
            title: live.title,
            file: live.file,
            unsynced: true,
          });
        }
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  public getMergedAnchors(): MergedAnchorEntry[] {
    const manifest = this.getManifest();
    const byId = new Map<string, MergedAnchorEntry>();

    // 1. Custom HTML & non-xref anchors from Pass-1 manifest
    if (manifest?.anchors) {
      for (const anchor of Object.values(manifest.anchors)) {
        byId.set(anchor.id, {
          id: anchor.id,
          label: anchor.label,
          tag: anchor.tag,
          file: anchor.file,
          isXref: false,
        });
      }
    }

    // 2. Live Yjs custom HTML / Pandoc anchors across all included files
    for (const scanned of this.scanAllLiveFiles()) {
      for (const live of scanned.anchors.values()) {
        const existing = byId.get(live.id);
        if (existing) {
          if (!existing.label && live.label) existing.label = live.label;
          if (!existing.tag && live.tag) existing.tag = live.tag;
          if (!existing.file && live.file) existing.file = live.file;
        } else {
          byId.set(live.id, {
            id: live.id,
            label: live.label,
            tag: live.tag,
            file: live.file,
            isXref: false,
          });
        }
      }
    }

    // 3. Also include Quarto xrefs (valid fragment targets for `[text](#sec-...)`)
    for (const xref of this.getMergedXrefs()) {
      if (!byId.has(xref.id)) {
        byId.set(xref.id, {
          id: xref.id,
          label: xref.title && xref.title !== xref.label ? `${xref.label} · ${xref.title}` : xref.label,
          tag: xref.type,
          file: xref.file,
          isXref: true,
        });
      }
    }

    return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  public getLiveFootnotes(): LiveFootnoteTarget[] {
    const byId = new Map<string, LiveFootnoteTarget>();
    for (const scanned of this.scanAllLiveFiles()) {
      for (const fn of scanned.footnotes.values()) {
        if (!byId.has(fn.id)) {
          byId.set(fn.id, fn);
        }
      }
    }
    return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  public getCitations() {
    const manifest = this.getManifest();
    if (!manifest) return [];
    return Object.values(manifest.citations).sort((a, b) => a.key.localeCompare(b.key));
  }
}

function isInsideBracketedCitation(lineBeforeAt: string): boolean {
  const lastOpen = lineBeforeAt.lastIndexOf("[");
  if (lastOpen === -1) return false;
  const lastClose = lineBeforeAt.lastIndexOf("]");
  return lastOpen > lastClose;
}

/**
 * Create the CodeMirror 6 `CompletionSource` array for Prozen's in-browser editor:
 * 1. `@` citations (`.bib` / Pass-1 CSL) & Quarto cross-references (`sec-`, `fig-`, `tbl-`, `eq-`, etc.)
 * 2. `](#` Markdown fragment links to custom HTML `id=*` anchors, Pandoc `{#id}` targets, and xrefs
 * 3. `[^` footnote references across the root `.qmd` and all `{{< include >}}` files
 */
export function createProzenCompletionSources(options: {
  doc: Y.Doc;
  currentFile: string;
  getManifest: () => PreviewManifest | null;
}): CompletionSource[] {
  const index = new DocumentCompletionIndex(options.doc, options.getManifest);
  const { currentFile } = options;

  const atCompletionSource: CompletionSource = (
    context: CompletionContext,
  ): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const col = context.pos - line.from;
    const lineBefore = line.text.slice(0, col);

    if (isInsideInlineCode(lineBefore, col)) return null;

    const match = /(?:^|[\s(\[{;,-])(@[a-zA-Z0-9_:.#$%&+?<>~/-]*)$/.exec(lineBefore);
    if (!match) return null;

    const token = match[1]!;
    const from = context.pos - token.length;
    const beforeAt = lineBefore.slice(0, lineBefore.length - token.length);
    const inBrackets = isInsideBracketedCitation(beforeAt);

    const completions: Completion[] = [];

    for (const xref of index.getMergedXrefs()) {
      const fileHint = formatCrossFileSuffix(xref.file, currentFile);
      const detailParts = [xref.label];
      if (xref.unsynced) detailParts.push("unsynced");
      if (fileHint) detailParts.push(fileHint);

      const infoParts: string[] = [];
      if (xref.title && xref.title !== xref.label) infoParts.push(xref.title);
      if (fileHint) infoParts.push(`File: ${fileHint}`);

      completions.push({
        label: `@${xref.id}`,
        type: "variable",
        detail: detailParts.join(" · "),
        info: infoParts.length > 0 ? infoParts.join("\n") : undefined,
        boost: inBrackets ? 1 : 2,
      });
    }

    for (const cite of index.getCitations()) {
      const fullRef = cite.hoverHtml ? stripHtmlToText(cite.hoverHtml) : cite.title;
      completions.push({
        label: `@${cite.key}`,
        type: "constant",
        detail: cite.inline,
        info: fullRef || undefined,
        boost: inBrackets ? 2 : 1,
      });
    }

    if (completions.length === 0) return null;

    return {
      from,
      options: completions,
      validFor: /^@[a-zA-Z0-9_:.#$%&+?<>~/-]*$/,
    };
  };

  const anchorLinkCompletionSource: CompletionSource = (
    context: CompletionContext,
  ): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const col = context.pos - line.from;
    const lineBefore = line.text.slice(0, col);

    if (isInsideInlineCode(lineBefore, col)) return null;

    const match = /\]\((#[a-zA-Z0-9_.:-]*)$/.exec(lineBefore);
    if (!match) return null;

    const token = match[1]!;
    const from = context.pos - token.length;
    const anchors = index.getMergedAnchors();
    if (anchors.length === 0) return null;

    const completions: Completion[] = anchors.map((anchor) => {
      const fileHint = formatCrossFileSuffix(anchor.file, currentFile);
      const detailParts: string[] = [];
      if (anchor.label) {
        detailParts.push(anchor.label);
      } else if (anchor.tag) {
        detailParts.push(`<${anchor.tag}>`);
      }
      if (fileHint) detailParts.push(fileHint);

      return {
        label: `#${anchor.id}`,
        type: anchor.isXref ? "variable" : "property",
        detail: detailParts.join(" · ") || undefined,
        info: fileHint ? `Defined in ${fileHint}` : undefined,
        boost: anchor.isXref ? 1 : 2,
      };
    });

    return {
      from,
      options: completions,
      validFor: /^#[a-zA-Z0-9_.:-]*$/,
    };
  };

  const footnoteCompletionSource: CompletionSource = (
    context: CompletionContext,
  ): CompletionResult | null => {
    const line = context.state.doc.lineAt(context.pos);
    const col = context.pos - line.from;
    const lineBefore = line.text.slice(0, col);

    if (isInsideInlineCode(lineBefore, col)) return null;

    const match = /(\[\^[^\s\]]*)$/.exec(lineBefore);
    if (!match) return null;

    // Don't pop up while editing an existing footnote definition header `[^id]:`
    const lineAfter = line.text.slice(col);
    if (col === match[1]!.length && /^[^\s\]]*\]:/.test(lineAfter)) {
      return null;
    }

    const token = match[1]!;
    const from = context.pos - token.length;
    const footnotes = index.getLiveFootnotes();
    if (footnotes.length === 0) return null;

    const completions: Completion[] = footnotes.map((fn) => {
      const fileHint = formatCrossFileSuffix(fn.file, currentFile);
      const detailParts: string[] = [];
      if (fn.preview) detailParts.push(fn.preview);
      if (fileHint) detailParts.push(fileHint);

      return {
        label: `[^${fn.id}]`,
        type: "text",
        detail: detailParts.join(" · ") || undefined,
        info: fileHint ? `Defined in ${fileHint}` : undefined,
        apply(view, _completion, applyFrom, applyTo) {
          const nextChar = view.state.doc.sliceString(applyTo, applyTo + 1);
          const insert = nextChar === "]" ? `[^${fn.id}` : `[^${fn.id}]`;
          const cursorPos = applyFrom + `[^${fn.id}]`.length;
          view.dispatch({
            changes: { from: applyFrom, to: applyTo, insert },
            selection: { anchor: cursorPos },
          });
        },
      };
    });

    return {
      from,
      options: completions,
      validFor: /^\[\^[^\s\]]*$/,
    };
  };

  return [atCompletionSource, anchorLinkCompletionSource, footnoteCompletionSource];
}

/**
 * Evaluate completion sources at a given cursor position in a Markdown string.
 */
export function evaluateCompletionSources(
  sources: readonly CompletionSource[],
  text: string,
  pos: number = text.length,
  explicit = true,
): CompletionResult | null {
  const state = EditorState.create({ doc: text });
  const ctx = new CompletionContext(state, pos, explicit);
  for (const src of sources) {
    const res = src(ctx);
    if (res && !(res instanceof Promise)) return res;
  }
  return null;
}
