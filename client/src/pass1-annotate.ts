import type MarkdownIt from "markdown-it";
import { MARKERS } from "@prozen/shared";
import { type EditableBlockMap, extractEditableBlockMaps } from "./renderer.ts";

interface DomBlockCandidate {
  el: HTMLElement;
  tag: string;
  text: string;
}

const SKIP_CONTAINER_SELECTORS = [
  ".prozen-cell-wrapper",
  `#${MARKERS.editorSlotId}`,
  ".callout-header",
  ".quarto-title-meta",
  ".code-copy-outer-scaffold",
];

function shouldSkipSubtree(el: Element): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag === "script" || tag === "style" || tag === "nav" || tag === "template") {
    return true;
  }
  for (const sel of SKIP_CONTAINER_SELECTORS) {
    if (el.matches(sel)) return true;
  }
  return false;
}

function isDisplayMathParagraph(el: Element): boolean {
  if (el.tagName.toLowerCase() !== "p") return false;
  const children = Array.from(el.children);
  if (children.length !== 1) return false;
  if (!children[0]!.classList.contains("math") || !children[0]!.classList.contains("display")) {
    return false;
  }
  // Ensure there isn't substantial prose outside the display math span
  const cloneText = (el.textContent ?? "").trim();
  const mathText = (children[0]!.textContent ?? "").trim();
  return cloneText.length <= mathText.length + 8;
}

function collectPass1DomBlocks(root: Element): DomBlockCandidate[] {
  const out: DomBlockCandidate[] = [];

  const walk = (node: Element) => {
    for (const child of Array.from(node.children)) {
      if (shouldSkipSubtree(child)) continue;

      const tag = child.tagName.toLowerCase();

      if (/^h[1-6]$/.test(tag)) {
        out.push({ el: child as HTMLElement, tag, text: child.textContent ?? "" });
        continue;
      }

      if (tag === "p") {
        const normalizedTag = isDisplayMathParagraph(child) ? "math" : "p";
        out.push({ el: child as HTMLElement, tag: normalizedTag, text: child.textContent ?? "" });
        continue;
      }

      if (tag === "figcaption") {
        out.push({ el: child as HTMLElement, tag: "p", text: child.textContent ?? "" });
        continue;
      }

      if (tag === "ul" || tag === "ol" || tag === "blockquote" || tag === "table" || tag === "pre") {
        out.push({ el: child as HTMLElement, tag, text: child.textContent ?? "" });
        continue;
      }

      if (child.classList.contains("math") && child.classList.contains("display")) {
        out.push({ el: child as HTMLElement, tag: "math", text: child.textContent ?? "" });
        continue;
      }

      // Quarto wraps non-executable fenced code blocks in `<div class="sourceCode"><pre>...</pre></div>`
      if (child.classList.contains("sourceCode")) {
        const pre = child.querySelector("pre");
        if (pre) {
          out.push({ el: child as HTMLElement, tag: "pre", text: pre.textContent ?? "" });
        }
        continue;
      }

      // Quarto wraps tables inside `<div id="tbl-..." class="quarto-float ...">` containing `<figure>` + `<table>` + `<figcaption>`
      if (child.classList.contains("quarto-float-tbl")) {
        const table = child.querySelector("table");
        if (table) {
          out.push({ el: child as HTMLElement, tag: "table", text: child.textContent ?? "" });
        }
        continue;
      }

      // Descend into structural wrappers (<section>, <div class="callout">, <figure>, etc.)
      walk(child);
    }
  };

  walk(root);
  return out;
}

function normalizeWords(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/[`*_~[\](){}@#\\$]/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2)
    .slice(0, 16);
}

function textOverlapScore(a: string, b: string): number {
  const wa = normalizeWords(a);
  const wb = new Set(normalizeWords(b));
  if (wa.length === 0 || wb.size === 0) return 0;
  let hits = 0;
  for (const w of wa) {
    if (wb.has(w)) hits++;
  }
  return hits / Math.max(wa.length, 1);
}

function tagsCompatible(domTag: string, mdTag: string): boolean {
  if (domTag === mdTag) return true;
  if (/^h[1-6]$/.test(domTag) && /^h[1-6]$/.test(mdTag)) return true;
  if (domTag === "p" && mdTag === "math") return true;
  if (domTag === "math" && mdTag === "p") return true;
  return false;
}

/**
 * Non-destructively annotate Pass-1 Quarto HTML prose blocks inside `host` with
 * `data-prozen-editable="true"`, `data-prozen-file`, `data-prozen-line`, and
 * `data-prozen-line-end`, keeping untouched Quarto HTML 100% authentic until edited.
 */
export function annotatePass1Region(
  host: HTMLElement,
  md: MarkdownIt,
  file: string,
  regionId: string,
  chunkContent: string,
  lineOffset: number,
): number {
  const mdBlocks: EditableBlockMap[] = extractEditableBlockMaps(md, chunkContent, lineOffset, file);
  if (mdBlocks.length === 0) return 0;

  const domBlocks = collectPass1DomBlocks(host);
  if (domBlocks.length === 0) return 0;

  let di = 0;
  let mi = 0;
  let annotated = 0;

  const applyAttrs = (dom: DomBlockCandidate, block: EditableBlockMap) => {
    dom.el.setAttribute(MARKERS.editableAttr, "true");
    dom.el.setAttribute(MARKERS.fileAttr, file);
    dom.el.setAttribute(MARKERS.regionAttr, regionId);
    dom.el.setAttribute(MARKERS.lineAttr, String(block.startLine));
    dom.el.setAttribute(MARKERS.lineEndAttr, String(block.endLine));
    annotated++;
  };

  while (di < domBlocks.length && mi < mdBlocks.length) {
    const dom = domBlocks[di]!;
    const block = mdBlocks[mi]!;

    if (tagsCompatible(dom.tag, block.tag)) {
      // Check if skipping 1 extra DOM/MD element gives a dramatically better text match
      // (handles occasional Pandoc-inserted captions/wrappers cleanly).
      const directScore = textOverlapScore(dom.text, block.text);
      if (directScore >= 0.2 || (dom.tag === "math" && block.tag === "math")) {
        applyAttrs(dom, block);
        di++;
        mi++;
        continue;
      }

      // Small lookahead (up to 3 items) to see if either stream has an extra item
      let bestShiftD = 0;
      let bestShiftM = 0;
      let bestScore = directScore;

      for (let sd = 0; sd <= 3 && di + sd < domBlocks.length; sd++) {
        for (let sm = 0; sm <= 3 && mi + sm < mdBlocks.length; sm++) {
          if (sd === 0 && sm === 0) continue;
          const candD = domBlocks[di + sd]!;
          const candM = mdBlocks[mi + sm]!;
          if (!tagsCompatible(candD.tag, candM.tag)) continue;
          const score = textOverlapScore(candD.text, candM.text);
          if (score > bestScore + 0.25) {
            bestScore = score;
            bestShiftD = sd;
            bestShiftM = sm;
          }
        }
      }

      di += bestShiftD;
      mi += bestShiftM;
      applyAttrs(domBlocks[di]!, mdBlocks[mi]!);
      di++;
      mi++;
      continue;
    }

    // Incompatible tags: look ahead up to 3 in either stream
    let matched = false;
    for (let look = 1; look <= 3; look++) {
      if (di + look < domBlocks.length && tagsCompatible(domBlocks[di + look]!.tag, block.tag)) {
        di += look;
        matched = true;
        break;
      }
      if (mi + look < mdBlocks.length && tagsCompatible(dom.tag, mdBlocks[mi + look]!.tag)) {
        mi += look;
        matched = true;
        break;
      }
    }
    if (!matched) {
      di++;
      mi++;
    }
  }

  return annotated;
}
