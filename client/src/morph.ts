import { Idiomorph } from "idiomorph";
import { MARKERS } from "@prozen/shared";
import { makeCellDomId, makeInlineDomId } from "./renderer.ts";

/**
 * Surgical DOM hydration and morphing with live cell subtree preservation.
 *
 * On initial Pass-1 page load, `hydrateDocument` locates every `prozen:region-start..end`
 * and `prozen:cell-start..end` comment pair, normalizes any cross-section boundaries
 * introduced by Pandoc's `--section-divs`, and wraps them in `display: contents` hosts.
 *
 * On subsequent keystrokes, `morphRegion` runs `Idiomorph` directly in-place on the region
 * host while returning `false` in `beforeNodeMorphed` for matching `.prozen-cell-wrapper`
 * elements — so interactive Plotly/Observable/WGLMakie plots, iframes, and lightbox listeners
 * are never detached or reset!
 */

export interface Pass1HeadingMeta {
  /** Heading tag level 1..6 */
  level: number;
  /** Clean Pass-1 heading text (excluding .header-section-number and .anchorjs-link) */
  text: string;
  /** Text of `<span class="header-section-number">`, if present (e.g. "2.1") */
  sectionNumber?: string;
  /** Original class attribute on the heading element (e.g. "anchored", "unnumbered") */
  headingClass?: string;
  /** Original `data-anchor-id` attribute on the heading element, if present */
  anchorId?: string;
}

export interface Pass1SectionMeta {
  /** Exact Pass-1 `<section id="...">` (e.g. "sec-introduction", "chimoio", "mcmc-diagnostics-2") */
  id: string;
  /** Heading level 1..6 */
  level: number;
  /** Full Pass-1 className on `<section>` (e.g. "level1 unnumbered", "level2") */
  sectionClass: string;
  /** Preserved heading presentation metadata for the section's direct heading */
  heading: Pass1HeadingMeta | null;
}

export interface RegionSectionSnapshot {
  /**
   * When `host.parentElement` is an enclosing `<section class="levelN">` (from Pass-3
   * comment normalization, e.g. `# Methods` followed by included `##` files), record its
   * level/id/heading so morphing does not emit a duplicate nested `<section>`.
   */
  enclosingSectionLevel: number;
  enclosingSectionId: string;
  enclosingHeading: Pass1HeadingMeta | null;
  /** Ordered list of all Pass-1 `<section>` elements originally inside this region host */
  sections: Pass1SectionMeta[];
}

export interface HydratedState {
  /** regionId -> display:contents host element */
  regionHosts: Map<string, HTMLElement>;
  /** file -> Map<cellId, preserved live wrapper element> */
  cellCache: Map<string, Map<string, HTMLElement>>;
  /** file -> Map<inlineDomId, preserved live inline element (e.g. reactive OJS spans)> */
  inlineCache: Map<string, Map<string, HTMLElement>>;
  /** regionId -> Pass-1 `<section>` structure snapshot captured before any morph */
  regionSections: Map<string, RegionSectionSnapshot>;
  /** section id -> original Pass-1 `<section>` DOM element (restored if temporarily detached) */
  sectionCache: Map<string, HTMLElement>;
  /** True when the Pass-1 document uses Pandoc `--section-divs` `<section>` elements */
  usesSectionDivs: boolean;
  /** Mounted inline Markdown block editor slot (preserved untouched across morphs) */
  activeEditorSlot: HTMLElement | null;
}

export interface MorphOptions {
  /** Invoked if the active editor slot had to be re-attached into a new parent after morph */
  onEditorSlotRestored?: () => void;
}

const REGION_START_RE = new RegExp(
  `${MARKERS.regionStartPrefix}\\s+file="([^"]+)"\\s+region="([^"]+)"`,
);
const REGION_END_RE = new RegExp(
  `${MARKERS.regionEndPrefix}\\s+file="([^"]+)"\\s+region="([^"]+)"`,
);
const CELL_START_RE = new RegExp(`${MARKERS.cellStartPrefix}\\s+id="([^"]+)"`);
const CELL_END_RE = new RegExp(`${MARKERS.cellEndPrefix}\\s+id="([^"]+)"`);

function collectAllComments(root: Node): Comment[] {
  const comments: Comment[] = [];
  const doc = root.ownerDocument ?? (root as Document);
  const walker = doc.createTreeWalker(root, 128 /* NodeFilter.SHOW_COMMENT */);
  let node = walker.nextNode();
  while (node) {
    comments.push(node as Comment);
    node = walker.nextNode();
  }
  return comments;
}

/**
 * True if there are no Element nodes or non-whitespace Text nodes after `node`
 * within its current parent (other Comment nodes are ignored).
 */
function isTrailingInParent(node: Node): boolean {
  let sib = node.nextSibling;
  while (sib) {
    if (sib.nodeType === 1) return false;
    if (sib.nodeType === 3 && (sib.textContent ?? "").trim().length > 0) return false;
    sib = sib.nextSibling;
  }
  return true;
}

/**
 * Find the next sibling Element after `node`, skipping whitespace Text and Comment nodes.
 * Returns null if a non-whitespace Text node comes first.
 */
function nextElementIgnoringWhitespaceAndComments(node: Node): Element | null {
  let sib = node.nextSibling;
  while (sib) {
    if (sib.nodeType === 1) return sib as Element;
    if (sib.nodeType === 3 && (sib.textContent ?? "").trim().length > 0) return null;
    sib = sib.nextSibling;
  }
  return null;
}

/**
 * Normalize Pandoc `--section-divs` comment placement across ALL region pairs
 * before any DOM wrapping occurs.
 *
 * Pandoc wraps headings in `<section>` elements and places RawBlock HTML comments
 * right before a heading into the *tail* of the previous `<section>`. That traps:
 * - `region-end` of file N at the tail of section N, AND
 * - `region-start` of file N+1 ALSO at the tail of section N!
 *
 * Normalizing in 3 passes puts every `(start, end)` pair in the exact same parent:
 * 1. Hoist trailing `start` comments out of `<section>`s that don't contain their `end`.
 * 2. Hoist trailing `end` comments out of `<section>`s that don't contain their `start`.
 * 3. If a `start` sits right before a `<section>` that contains its `end` (e.g., an `# H1`
 *    heading in the root file followed by `## H2` included files), descend `start` into
 *    that `<section>` so it wraps only its own heading/prose without swallowing siblings.
 */
function normalizeSectionCommentPairs(
  pairs: Array<{ start: Comment; end: Comment }>,
): void {
  // Pass 1: Hoist trailing start comments out of preceding <section>s
  for (const { start, end } of pairs) {
    while (
      start.parentNode &&
      start.parentNode.nodeType === 1 &&
      (start.parentNode as Element).tagName === "SECTION" &&
      !start.parentNode.contains(end) &&
      isTrailingInParent(start)
    ) {
      const sec = start.parentNode;
      if (!sec.parentNode) break;
      sec.parentNode.insertBefore(start, sec.nextSibling);
    }
  }

  // Pass 2: Hoist trailing end comments out of enclosing <section>s
  for (const { start, end } of pairs) {
    while (
      end.parentNode &&
      end.parentNode !== start.parentNode &&
      end.parentNode.nodeType === 1 &&
      (end.parentNode as Element).tagName === "SECTION" &&
      !end.parentNode.contains(start) &&
      isTrailingInParent(end)
    ) {
      const sec = end.parentNode;
      if (!sec.parentNode) break;
      sec.parentNode.insertBefore(end, sec.nextSibling);
    }
  }

  // Pass 3: Descend start into a leading <section> when end lives inside that <section>
  for (const { start, end } of pairs) {
    while (start.parentNode && start.parentNode !== end.parentNode) {
      const nextEl = nextElementIgnoringWhitespaceAndComments(start);
      if (nextEl && nextEl.tagName === "SECTION" && nextEl.contains(end)) {
        nextEl.insertBefore(start, nextEl.firstChild);
      } else {
        break;
      }
    }
  }
}

function alignCommentSiblings(startComment: Comment, endComment: Comment): boolean {
  if (!startComment.parentNode || !endComment.parentNode) return false;
  if (startComment.parentNode === endComment.parentNode) return true;
  normalizeSectionCommentPairs([{ start: startComment, end: endComment }]);
  return startComment.parentNode === endComment.parentNode;
}

/**
 * Wrap all DOM nodes strictly between `startComment` and `endComment` in `wrapper`
 * without detaching and re-attaching if unnecessary (runs once on initial hydration).
 */
function wrapBetweenComments(
  startComment: Comment,
  endComment: Comment,
  wrapper: HTMLElement,
): boolean {
  if (!alignCommentSiblings(startComment, endComment)) {
    return false;
  }
  const parent = startComment.parentNode!;
  const nodes: Node[] = [];
  let cur = startComment.nextSibling;
  while (cur && cur !== endComment) {
    nodes.push(cur);
    cur = cur.nextSibling;
  }
  // If cur !== endComment, endComment was not after startComment
  if (cur !== endComment) return false;

  parent.insertBefore(wrapper, startComment.nextSibling);
  for (const n of nodes) {
    wrapper.appendChild(n);
  }
  return true;
}

function getHeadingLevel(el: Element): number | null {
  const m = el.tagName.match(/^H([1-6])$/);
  return m ? Number(m[1]) : null;
}

function getSectionLevel(sec: Element): number {
  const m = sec.className.match(/\blevel([1-6])\b/);
  if (m) return Number(m[1]);
  for (const child of Array.from(sec.children)) {
    const lvl = getHeadingLevel(child);
    if (lvl !== null) return lvl;
  }
  return 1;
}

function extractCleanHeadingText(heading: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType === 1) {
      const el = node as Element;
      if (
        el.classList.contains("header-section-number") ||
        el.classList.contains("anchorjs-link")
      ) {
        return;
      }
      for (const child of Array.from(el.childNodes)) {
        walk(child);
      }
    }
  };
  walk(heading);
  return parts.join("").replace(/\s+/g, " ").trim();
}

function extractHeadingMeta(heading: Element): Pass1HeadingMeta {
  const level = getHeadingLevel(heading) ?? 1;
  const numEl = heading.querySelector(".header-section-number");
  const sectionNumber = numEl?.textContent?.trim() || undefined;
  const headingClass = heading.getAttribute("class")?.trim() || undefined;
  const anchorId = heading.getAttribute("data-anchor-id")?.trim() || undefined;
  return {
    level,
    text: extractCleanHeadingText(heading),
    sectionNumber,
    headingClass,
    anchorId,
  };
}

/**
 * Pandoc `auto_identifiers` slugification:
 * lowercase, strip punctuation except `_`, `-`, `.`, convert spaces to `-`,
 * strip leading non-letters, fallback to `"section"`.
 */
export function pandocAutoSlug(rawText: string): string {
  const cleaned = rawText
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_.-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/^[^\p{L}]+/u, "");
  return cleaned || "section";
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function allocateUniqueSlug(baseSlug: string, usedIds: Set<string>): string {
  if (!usedIds.has(baseSlug)) {
    usedIds.add(baseSlug);
    return baseSlug;
  }
  let n = 1;
  while (usedIds.has(`${baseSlug}-${n}`)) {
    n++;
  }
  const candidate = `${baseSlug}-${n}`;
  usedIds.add(candidate);
  return candidate;
}

function captureRegionSectionSnapshot(
  host: HTMLElement,
  sectionCache: Map<string, HTMLElement>,
): RegionSectionSnapshot {
  let enclosingSectionLevel = 0;
  let enclosingSectionId = "";
  let enclosingHeading: Pass1HeadingMeta | null = null;

  const parent = host.parentElement;
  if (parent && parent.tagName === "SECTION") {
    enclosingSectionLevel = getSectionLevel(parent);
    enclosingSectionId = parent.id || "";
    if (enclosingSectionId) {
      sectionCache.set(enclosingSectionId, parent);
    }
    for (const child of Array.from(host.children)) {
      const lvl = getHeadingLevel(child);
      if (lvl !== null && lvl <= enclosingSectionLevel) {
        enclosingHeading = extractHeadingMeta(child);
        break;
      }
    }
  }

  const sections: Pass1SectionMeta[] = [];
  const hostSections = host.querySelectorAll<HTMLElement>("section");
  for (const sec of hostSections) {
    if (sec.closest(".prozen-cell-wrapper")) continue;
    let directHeading: Element | null = null;
    for (const child of Array.from(sec.children)) {
      if (getHeadingLevel(child) !== null) {
        directHeading = child;
        break;
      }
    }
    const level = directHeading ? (getHeadingLevel(directHeading) ?? getSectionLevel(sec)) : getSectionLevel(sec);
    const id = sec.id || "";
    const sectionClass = sec.className.trim() || `level${level}`;
    sections.push({
      id,
      level,
      sectionClass,
      heading: directHeading ? extractHeadingMeta(directHeading) : null,
    });
    if (id) {
      sectionCache.set(id, sec);
    }
  }

  return {
    enclosingSectionLevel,
    enclosingSectionId,
    enclosingHeading,
    sections,
  };
}

function mergeSectionClasses(
  pass1SectionClass: string | undefined,
  level: number,
  headingClassAttr: string | null,
): string {
  const classes = new Set<string>([`level${level}`]);
  if (pass1SectionClass) {
    for (const cls of pass1SectionClass.split(/\s+/)) {
      if (!cls || /^level[1-6]$/.test(cls) || cls === "anchored" || cls === "unnumbered") continue;
      classes.add(cls);
    }
  }
  if (headingClassAttr) {
    for (const cls of headingClassAttr.split(/\s+/)) {
      if (!cls || /^level[1-6]$/.test(cls) || cls === "anchored") continue;
      classes.add(cls);
    }
  }
  return Array.from(classes).join(" ");
}

function applyPass1HeadingPresentation(
  doc: Document,
  headingEl: Element,
  pass1Heading: Pass1HeadingMeta | null,
  sectionId: string,
): void {
  if (!pass1Heading) return;

  if (pass1Heading.headingClass) {
    for (const cls of pass1Heading.headingClass.split(/\s+/)) {
      if (cls === "anchored") {
        headingEl.classList.add("anchored");
      }
    }
  }

  if (pass1Heading.anchorId || headingEl.classList.contains("anchored")) {
    headingEl.setAttribute("data-anchor-id", sectionId || pass1Heading.anchorId || "");
  }

  if (
    pass1Heading.sectionNumber &&
    !headingEl.classList.contains("unnumbered") &&
    !headingEl.querySelector(".header-section-number")
  ) {
    const numSpan = doc.createElement("span");
    numSpan.className = "header-section-number";
    numSpan.textContent = pass1Heading.sectionNumber;
    const space = doc.createTextNode(" ");
    headingEl.insertBefore(space, headingEl.firstChild);
    headingEl.insertBefore(numSpan, space);
  }
}

/**
 * Wrap flat markdown-it heading HTML back into Pandoc `--section-divs` `<section id="..." class="levelN">`
 * containers matching the region's Pass-1 structure so Idiomorph mutates existing `<section>` nodes
 * in-place instead of detaching them (which would otherwise leave Quarto's `quarto.js` TOC scrollspy
 * referencing detached `<section>` elements with `offsetTop === 0`).
 */
export function wrapCompiledHtmlWithSections(
  doc: Document,
  compiledHtml: string,
  snapshot: RegionSectionSnapshot | undefined,
  usesSectionDivs: boolean,
): string {
  const hasSnapshotSections = Boolean(
    snapshot && (snapshot.sections.length > 0 || snapshot.enclosingSectionLevel > 0),
  );
  if (!usesSectionDivs && !hasSnapshotSections) {
    return compiledHtml;
  }

  const inputDiv = doc.createElement("div");
  inputDiv.innerHTML = compiledHtml;
  const nodes = Array.from(inputDiv.childNodes);

  // If caller already supplied <section> elements, or if there are no top-level headings, keep as-is
  let hasTopLevelHeading = false;
  for (const n of nodes) {
    if (n.nodeType === 1) {
      const el = n as Element;
      if (el.tagName === "SECTION") return compiledHtml;
      if (getHeadingLevel(el) !== null) hasTopLevelHeading = true;
    }
  }
  if (!hasTopLevelHeading) {
    return compiledHtml;
  }

  const enclosingLevel = snapshot?.enclosingSectionLevel ?? 0;
  const enclosingId = snapshot?.enclosingSectionId ?? "";
  const pass1Sections = snapshot?.sections ?? [];

  // Classify each top-level heading: either owned by host.parentElement (Configuration B)
  // or wrapped in its own `<section>` (Configuration A).
  let enclosingHeadingNodeIdx = -1;
  interface SectionHeadingEntry {
    nodeIdx: number;
    el: Element;
    level: number;
    explicitId: string;
    cleanText: string;
    autoSlug: string;
    matchedMeta: Pass1SectionMeta | null;
    resolvedId: string;
    sectionClass: string;
  }
  const sectionHeadings: SectionHeadingEntry[] = [];
  const headingByNodeIdx = new Map<number, SectionHeadingEntry>();

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!;
    if (n.nodeType !== 1) continue;
    const el = n as Element;
    const lvl = getHeadingLevel(el);
    if (lvl === null) continue;

    if (
      enclosingLevel > 0 &&
      enclosingHeadingNodeIdx === -1 &&
      sectionHeadings.length === 0 &&
      lvl <= enclosingLevel
    ) {
      enclosingHeadingNodeIdx = i;
      continue;
    }

    const explicitId = el.getAttribute("id")?.trim() ?? "";
    const cleanText = extractCleanHeadingText(el);
    const entry: SectionHeadingEntry = {
      nodeIdx: i,
      el,
      level: lvl,
      explicitId,
      cleanText,
      autoSlug: pandocAutoSlug(cleanText),
      matchedMeta: null,
      resolvedId: "",
      sectionClass: `level${lvl}`,
    };
    sectionHeadings.push(entry);
    headingByNodeIdx.set(i, entry);
  }

  // Pass 1 matching: exact explicit ID, exact auto-slug, disambiguated auto-slug (`slug-N`),
  // or exact normalized Pass-1 heading text at the same level.
  const claimed = new Set<number>();

  const claimFirst = (predicate: (meta: Pass1SectionMeta) => boolean): Pass1SectionMeta | null => {
    for (let idx = 0; idx < pass1Sections.length; idx++) {
      if (claimed.has(idx)) continue;
      const meta = pass1Sections[idx]!;
      if (predicate(meta)) {
        claimed.add(idx);
        return meta;
      }
    }
    return null;
  };

  // 1a. Explicit {#id} matches first
  for (const h of sectionHeadings) {
    if (!h.explicitId) continue;
    const m = claimFirst((meta) => meta.id === h.explicitId);
    if (m) h.matchedMeta = m;
  }

  // 1b. Exact auto-slug matches
  for (const h of sectionHeadings) {
    if (h.matchedMeta || h.explicitId) continue;
    const m = claimFirst((meta) => meta.id === h.autoSlug && meta.level === h.level);
    if (m) h.matchedMeta = m;
  }

  // 1c. Disambiguated Pandoc auto-slug matches (e.g. `mcmc-diagnostics-2`)
  for (const h of sectionHeadings) {
    if (h.matchedMeta || h.explicitId) continue;
    const re = new RegExp(`^${escapeRegExp(h.autoSlug)}-\\d+$`);
    const m = claimFirst((meta) => meta.level === h.level && re.test(meta.id));
    if (m) h.matchedMeta = m;
  }

  // 1d. Exact normalized heading text matches (handles math/Unicode headings like `R₀`)
  for (const h of sectionHeadings) {
    if (h.matchedMeta || h.explicitId) continue;
    const lowerClean = h.cleanText.toLowerCase();
    const m = claimFirst(
      (meta) =>
        meta.level === h.level &&
        Boolean(meta.heading?.text) &&
        meta.heading!.text.toLowerCase() === lowerClean,
    );
    if (m) h.matchedMeta = m;
  }

  // Pass 2: positional same-level fallback for headings whose title was edited in-place
  for (const h of sectionHeadings) {
    if (h.matchedMeta || h.explicitId) continue;
    const m = claimFirst((meta) => meta.level === h.level);
    if (m) h.matchedMeta = m;
  }

  // Pass 3: finalize IDs and section classes
  const usedIds = new Set<string>();
  if (enclosingId) usedIds.add(enclosingId);
  for (const h of sectionHeadings) {
    if (h.matchedMeta?.id) usedIds.add(h.matchedMeta.id);
    if (h.explicitId) usedIds.add(h.explicitId);
  }

  for (const h of sectionHeadings) {
    if (h.explicitId) {
      h.resolvedId = h.explicitId;
    } else if (h.matchedMeta?.id) {
      h.resolvedId = h.matchedMeta.id;
    } else {
      h.resolvedId = allocateUniqueSlug(h.autoSlug, usedIds);
    }
    h.sectionClass = mergeSectionClasses(
      h.matchedMeta?.sectionClass,
      h.level,
      h.el.getAttribute("class"),
    );
  }

  // Build nested <section> DOM tree matching Pandoc --section-divs
  const outDiv = doc.createElement("div");
  const stack: Array<{ level: number; section: HTMLElement }> = [];
  const currentContainer = (): Element =>
    stack.length > 0 ? stack[stack.length - 1]!.section : outDiv;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;

    // Keep the active inline editor slot immediately BEFORE the <section> when editing a heading
    if (node.nodeType === 1 && (node as Element).id === MARKERS.editorSlotId) {
      let nextElIdx = -1;
      for (let j = i + 1; j < nodes.length; j++) {
        const cand = nodes[j]!;
        if (cand.nodeType === 1) {
          nextElIdx = j;
          break;
        }
        if (cand.nodeType === 3 && (cand.textContent ?? "").trim().length > 0) {
          break;
        }
      }
      const nextHeading = nextElIdx !== -1 ? headingByNodeIdx.get(nextElIdx) : undefined;
      if (nextHeading) {
        while (stack.length > 0 && stack[stack.length - 1]!.level >= nextHeading.level) {
          stack.pop();
        }
      }
      currentContainer().appendChild(node);
      continue;
    }

    if (i === enclosingHeadingNodeIdx) {
      const headingEl = node as Element;
      if (enclosingId && headingEl.getAttribute("id") === enclosingId) {
        headingEl.removeAttribute("id");
      }
      applyPass1HeadingPresentation(doc, headingEl, snapshot?.enclosingHeading ?? null, enclosingId);
      outDiv.appendChild(headingEl);
      continue;
    }

    const secHeading = headingByNodeIdx.get(i);
    if (secHeading) {
      while (stack.length > 0 && stack[stack.length - 1]!.level >= secHeading.level) {
        stack.pop();
      }
      const sec = doc.createElement("section");
      if (secHeading.resolvedId) {
        sec.id = secHeading.resolvedId;
      }
      sec.className = secHeading.sectionClass;
      secHeading.el.removeAttribute("id");
      applyPass1HeadingPresentation(
        doc,
        secHeading.el,
        secHeading.matchedMeta?.heading ?? null,
        secHeading.resolvedId,
      );
      sec.appendChild(secHeading.el);
      currentContainer().appendChild(sec);
      stack.push({ level: secHeading.level, section: sec });
      continue;
    }

    currentContainer().appendChild(node);
  }

  return outDiv.innerHTML;
}

/**
 * Wrap the active inline editor slot (`#prozen-active-editor-slot`) together with its
 * live-rendered target preview block(s) (`[data-prozen-editing-target="true"]`) inside a
 * stable `#prozen-active-split-wrapper` container so horizontal split, vertical
 * side-by-side split, and MD-only layouts switch via pure CSS without detaching the
 * CodeMirror instance or losing focus.
 */
export function wrapActiveEditorSplit(doc: Document, html: string): string {
  if (!html.includes(MARKERS.editorSlotId)) {
    return html;
  }

  const container = doc.createElement("div");
  container.innerHTML = html;

  const slot = container.querySelector<HTMLElement>(`#${MARKERS.editorSlotId}`);
  if (!slot || !slot.parentElement) {
    return html;
  }

  const collectContiguousTargets = (start: Element | null): HTMLElement[] => {
    const out: HTMLElement[] = [];
    let cur = start;
    while (cur && cur.getAttribute(MARKERS.editingTargetAttr) === "true") {
      out.push(cur as HTMLElement);
      cur = cur.nextElementSibling;
    }
    return out;
  };

  let targets = collectContiguousTargets(slot.nextElementSibling);
  let mountParent: Element = slot.parentElement;
  let insertBeforeNode: Node = slot;

  // When editing a heading that begins a Pandoc `<section>`, `wrapCompiledHtmlWithSections`
  // places the editor slot immediately before `<section>`. Move the split wrapper inside
  // that `<section>` so the heading stays inside its `<section>` while pairing cleanly
  // side-by-side with the editor.
  if (targets.length === 0 && slot.nextElementSibling?.tagName === "SECTION") {
    const section = slot.nextElementSibling;
    const sectionTargets = collectContiguousTargets(section.firstElementChild);
    if (sectionTargets.length > 0) {
      targets = sectionTargets;
      mountParent = section;
      insertBeforeNode = sectionTargets[0]!;
    }
  }

  const wrapper = doc.createElement("div");
  wrapper.id = MARKERS.editorSplitId;
  wrapper.className = "prozen-split-wrapper";
  if (targets.length === 0) {
    wrapper.setAttribute("data-prozen-split-empty", "true");
  }

  const preview = doc.createElement("div");
  preview.className = "prozen-split-preview";

  mountParent.insertBefore(wrapper, insertBeforeNode);
  wrapper.appendChild(slot);
  for (const target of targets) {
    preview.appendChild(target);
  }
  wrapper.appendChild(preview);

  return container.innerHTML;
}

/**
 * One-time hydration on Pass-1 HTML load: wraps every region and executable cell
 * in `display: contents` hosts and populates the live cell cache.
 */
export function hydrateDocument(doc: Document): HydratedState {
  const regionHosts = new Map<string, HTMLElement>();
  const cellCache = new Map<string, Map<string, HTMLElement>>();
  const inlineCache = new Map<string, Map<string, HTMLElement>>();
  const regionSections = new Map<string, RegionSectionSnapshot>();
  const sectionCache = new Map<string, HTMLElement>();
  const inlineOccurrencesByFile = new Map<string, Map<string, number>>();

  const root = doc.body ?? doc.documentElement;
  const usesSectionDivs = Boolean(root.querySelector("section"));
  const allComments = collectAllComments(root);

  // 1. Wrap regions first
  const regionStarts = new Map<string, { file: string; regionId: string; node: Comment }>();
  const regionPairs: Array<{ file: string; regionId: string; start: Comment; end: Comment }> = [];

  for (const c of allComments) {
    const text = c.data.trim();
    const sm = text.match(REGION_START_RE);
    if (sm) {
      regionStarts.set(sm[2]!, { file: sm[1]!, regionId: sm[2]!, node: c });
      continue;
    }
    const em = text.match(REGION_END_RE);
    if (em) {
      const start = regionStarts.get(em[2]!);
      if (start) {
        regionPairs.push({ file: start.file, regionId: start.regionId, start: start.node, end: c });
        regionStarts.delete(em[2]!);
      }
    }
  }

  // Normalize ALL region comment pairs across Pandoc `--section-divs` boundaries
  // BEFORE wrapping any region so no start/end comment gets trapped inside a sibling host.
  normalizeSectionCommentPairs(regionPairs);

  for (const pair of regionPairs) {
    const host = doc.createElement("div");
    host.className = "prozen-region-host";
    host.setAttribute(MARKERS.fileAttr, pair.file);
    host.setAttribute(MARKERS.regionAttr, pair.regionId);
    host.style.display = "contents";

    if (wrapBetweenComments(pair.start, pair.end, host)) {
      regionHosts.set(pair.regionId, host);
    }
  }

  // 2. Wrap cells inside each region host
  for (const [regionId, host] of regionHosts.entries()) {
    const file = host.getAttribute(MARKERS.fileAttr) ?? "";
    let fileCells = cellCache.get(file);
    if (!fileCells) {
      fileCells = new Map();
      cellCache.set(file, fileCells);
    }

    const hostComments = collectAllComments(host);
    const cellStarts = new Map<string, Comment>();
    const cellPairs: Array<{ cellId: string; start: Comment; end: Comment }> = [];

    for (const c of hostComments) {
      const text = c.data.trim();
      const sm = text.match(CELL_START_RE);
      if (sm) {
        cellStarts.set(sm[1]!, c);
        continue;
      }
      const em = text.match(CELL_END_RE);
      if (em) {
        const start = cellStarts.get(em[1]!);
        if (start) {
          cellPairs.push({ cellId: em[1]!, start, end: c });
          cellStarts.delete(em[1]!);
        }
      }
    }

    for (const pair of cellPairs) {
      const wrapper = doc.createElement("div");
      wrapper.id = makeCellDomId(file, pair.cellId);
      wrapper.className = "prozen-cell-wrapper";
      wrapper.setAttribute(MARKERS.cellIdAttr, pair.cellId);
      wrapper.style.display = "contents";

      if (wrapBetweenComments(pair.start, pair.end, wrapper)) {
        // Remove the inner comment markers now that wrapper owns the cell subtree cleanly
        pair.start.remove();
        pair.end.remove();
        fileCells.set(pair.cellId, wrapper);
      }
    }

    // 3. Assign deterministic IDs and cache live `.prozen-inline` elements (important for reactive OJS inlines)
    let fileInlines = inlineCache.get(file);
    if (!fileInlines) {
      fileInlines = new Map();
      inlineCache.set(file, fileInlines);
    }
    let fileInlineOcc = inlineOccurrencesByFile.get(file);
    if (!fileInlineOcc) {
      fileInlineOcc = new Map();
      inlineOccurrencesByFile.set(file, fileInlineOcc);
    }

    const hostInlines = host.querySelectorAll<HTMLElement>(
      `.${MARKERS.inlineClass}[${MARKERS.inlineHashAttr}]`,
    );
    for (const el of hostInlines) {
      if (el.closest(".prozen-cell-wrapper")) continue;
      const inlineId = el.getAttribute(MARKERS.inlineHashAttr);
      if (!inlineId) continue;
      const occ = fileInlineOcc.get(inlineId) ?? 0;
      fileInlineOcc.set(inlineId, occ + 1);
      const domId = makeInlineDomId(file, inlineId, occ);
      if (!el.id) {
        el.id = domId;
      }
      fileInlines.set(el.id, el);
    }

    // 4. Snapshot authentic Pass-1 `<section>` structure & cache original section elements
    regionSections.set(regionId, captureRegionSectionSnapshot(host, sectionCache));
  }

  return {
    regionHosts,
    cellCache,
    inlineCache,
    regionSections,
    sectionCache,
    usesSectionDivs,
    activeEditorSlot: null,
  };
}

/**
 * Morph a single region's prose HTML in-place while leaving unchanged live cell
 * DOM subtrees completely untouched (zero detach, zero re-render of plots/widgets).
 */
export function morphRegion(
  state: HydratedState,
  file: string,
  regionId: string,
  compiledHtml: string,
  options?: MorphOptions,
): boolean {
  const host = state.regionHosts.get(regionId);
  if (!host) return false;

  const doc = host.ownerDocument;
  const fileCells = state.cellCache.get(file) ?? new Map<string, HTMLElement>();
  const fileInlines = state.inlineCache.get(file) ?? new Map<string, HTMLElement>();

  // Before morphing, ensure our cache holds references to any currently attached cells & live inlines in this host
  const currentWrappers = host.querySelectorAll<HTMLElement>(`.prozen-cell-wrapper[${MARKERS.cellIdAttr}]`);
  for (const el of currentWrappers) {
    const cid = el.getAttribute(MARKERS.cellIdAttr);
    if (cid && el.childNodes.length > 0) {
      fileCells.set(cid, el);
    }
  }
  state.cellCache.set(file, fileCells);

  const currentInlines = host.querySelectorAll<HTMLElement>(
    `.${MARKERS.inlineClass}[${MARKERS.inlineHashAttr}]`,
  );
  for (const el of currentInlines) {
    if (el.closest(".prozen-cell-wrapper")) continue;
    if (el.id && el.childNodes.length > 0) {
      fileInlines.set(el.id, el);
    }
  }
  state.inlineCache.set(file, fileInlines);

  const currentSections = host.querySelectorAll<HTMLElement>("section[id]");
  for (const sec of currentSections) {
    if (sec.closest(".prozen-cell-wrapper")) continue;
    if (sec.id && !state.sectionCache.has(sec.id)) {
      state.sectionCache.set(sec.id, sec);
    }
  }

  const sectionWrappedHtml = wrapCompiledHtmlWithSections(
    doc,
    compiledHtml,
    state.regionSections.get(regionId),
    state.usesSectionDivs,
  );
  const morphHtml = wrapActiveEditorSplit(doc, sectionWrappedHtml);

  Idiomorph.morph(host, morphHtml, {
    morphStyle: "innerHTML",
    callbacks: {
      beforeNodeMorphed(oldNode: Node, newNode: Node) {
        if (oldNode.nodeType === 1 && newNode.nodeType === 1) {
          const oldEl = oldNode as Element;
          const newEl = newNode as Element;

          if (oldEl.id === MARKERS.editorSlotId && newEl.id === MARKERS.editorSlotId) {
            return false;
          }

          // Preserve Pass-1 rendered Pandoc bibliography (`::: {#refs} :::`) when Markdown slot is empty
          if (
            oldEl.id === "refs" &&
            newEl.id === "refs" &&
            oldEl.children.length > 0 &&
            newEl.children.length === 0 &&
            (newEl.textContent ?? "").trim().length === 0
          ) {
            return false;
          }

          if (
            oldEl.classList.contains("prozen-cell-wrapper") &&
            newEl.classList.contains("prozen-cell-wrapper")
          ) {
            const oldCid = oldEl.getAttribute(MARKERS.cellIdAttr);
            const newCid = newEl.getAttribute(MARKERS.cellIdAttr);
            if (oldCid && oldCid === newCid && oldEl.childNodes.length > 0) {
              // Update line mapping attribute for scroll sync, then skip morphing children!
              const newLine = newEl.getAttribute(MARKERS.lineAttr);
              if (newLine) {
                oldEl.setAttribute(MARKERS.lineAttr, newLine);
              }
              return false;
            }
          }

          if (
            oldEl.classList.contains(MARKERS.inlineClass) &&
            newEl.classList.contains(MARKERS.inlineClass)
          ) {
            const oldHash = oldEl.getAttribute(MARKERS.inlineHashAttr);
            const newHash = newEl.getAttribute(MARKERS.inlineHashAttr);
            if (
              oldHash &&
              oldHash === newHash &&
              (!oldEl.id || !newEl.id || oldEl.id === newEl.id) &&
              oldEl.childNodes.length > 0
            ) {
              if (newEl.id && !oldEl.id) {
                oldEl.id = newEl.id;
              }
              return false;
            }
          }
        }
        return true;
      },
    },
  });

  // Restore any cached original Pass-1 `<section>` elements if Idiomorph created a fresh node
  // after a heading was temporarily removed and re-typed, so Quarto's `quarto.js` references
  // reconnect to the live DOM.
  let editorSlotMoved = false;
  const postSections = host.querySelectorAll<HTMLElement>("section[id]");
  for (const el of postSections) {
    if (el.closest(".prozen-cell-wrapper")) continue;
    const cached = state.sectionCache.get(el.id);
    if (cached && cached !== el && !cached.isConnected) {
      if (state.activeEditorSlot && el.contains(state.activeEditorSlot)) {
        editorSlotMoved = true;
      }
      cached.className = el.className;
      while (cached.firstChild) cached.firstChild.remove();
      while (el.firstChild) cached.appendChild(el.firstChild);
      el.replaceWith(cached);
    }
  }

  // Restore any cached live cells that were temporarily absent (e.g., broken fence mid-keystroke)
  // and just reappeared as empty placeholder `.prozen-cell-wrapper` nodes!
  const postWrappers = host.querySelectorAll<HTMLElement>(`.prozen-cell-wrapper[${MARKERS.cellIdAttr}]`);
  for (const el of postWrappers) {
    const cid = el.getAttribute(MARKERS.cellIdAttr);
    if (cid && el.childNodes.length === 0) {
      const cached = fileCells.get(cid);
      if (cached && cached !== el) {
        const line = el.getAttribute(MARKERS.lineAttr);
        if (line) cached.setAttribute(MARKERS.lineAttr, line);
        el.replaceWith(cached);
      }
    }
  }

  // Restore any cached live `.prozen-inline` elements (e.g., reactive OJS spans) that were
  // temporarily absent on a broken backtick and just reappeared as fresh static spans!
  const postInlines = host.querySelectorAll<HTMLElement>(
    `.${MARKERS.inlineClass}[${MARKERS.inlineHashAttr}]`,
  );
  for (const el of postInlines) {
    if (el.closest(".prozen-cell-wrapper")) continue;
    if (!el.id) continue;
    const cached = fileInlines.get(el.id);
    if (cached && cached !== el && !cached.isConnected) {
      el.replaceWith(cached);
    }
  }

  // Restore the live inline block editor slot if Idiomorph had to create a fresh placeholder
  // (e.g. on initial editor open or when a concurrent edit changes enclosing containers).
  if (state.activeEditorSlot) {
    const slotPlaceholder = host.querySelector<HTMLElement>(`#${MARKERS.editorSlotId}`);
    if (slotPlaceholder && slotPlaceholder !== state.activeEditorSlot) {
      slotPlaceholder.replaceWith(state.activeEditorSlot);
      options?.onEditorSlotRestored?.();
    } else if (editorSlotMoved) {
      options?.onEditorSlotRestored?.();
    }
  }

  return true;
}
