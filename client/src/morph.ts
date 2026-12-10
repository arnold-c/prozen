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

export interface HydratedState {
  /** regionId -> display:contents host element */
  regionHosts: Map<string, HTMLElement>;
  /** file -> Map<cellId, preserved live wrapper element> */
  cellCache: Map<string, Map<string, HTMLElement>>;
  /** file -> Map<inlineDomId, preserved live inline element (e.g. reactive OJS spans)> */
  inlineCache: Map<string, Map<string, HTMLElement>>;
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

/**
 * One-time hydration on Pass-1 HTML load: wraps every region and executable cell
 * in `display: contents` hosts and populates the live cell cache.
 */
export function hydrateDocument(doc: Document): HydratedState {
  const regionHosts = new Map<string, HTMLElement>();
  const cellCache = new Map<string, Map<string, HTMLElement>>();
  const inlineCache = new Map<string, Map<string, HTMLElement>>();
  const inlineOccurrencesByFile = new Map<string, Map<string, number>>();

  const root = doc.body ?? doc.documentElement;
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
  for (const host of regionHosts.values()) {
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
  }

  return { regionHosts, cellCache, inlineCache, activeEditorSlot: null };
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

  Idiomorph.morph(host, compiledHtml, {
    morphStyle: "innerHTML",
    callbacks: {
      beforeNodeMorphed(oldNode: Node, newNode: Node) {
        if (oldNode.nodeType === 1 && newNode.nodeType === 1) {
          const oldEl = oldNode as Element;
          const newEl = newNode as Element;

          if (oldEl.id === MARKERS.editorSlotId && newEl.id === MARKERS.editorSlotId) {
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
    }
  }

  return true;
}
