import { Idiomorph } from "idiomorph";
import { MARKERS } from "@prozen/shared";
import { makeCellDomId } from "./renderer.ts";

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
 * If Pandoc `--section-divs` placed `endComment` inside a `<section>` whose
 * ancestor is a sibling of `startComment`, hoist `endComment` right after that
 * `<section>` (when `endComment` is at the trailing boundary of that section)
 * so `startComment` and `endComment` share the same parent without swallowing
 * nested regions.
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

function alignCommentSiblings(startComment: Comment, endComment: Comment): boolean {
  if (!startComment.parentNode || !endComment.parentNode) return false;
  if (startComment.parentNode === endComment.parentNode) return true;

  // Case 1: endComment is at the trailing end of a <section> subtree that is a sibling of startComment
  let cur: Node | null = endComment;
  while (cur && cur.parentNode && cur.parentNode !== startComment.parentNode) {
    if (!isTrailingInParent(cur)) return false;
    const parentEl: Node = cur.parentNode;
    if (parentEl.nodeType !== 1 || (parentEl as Element).tagName !== "SECTION") {
      return false;
    }
    cur = parentEl;
  }
  if (cur && cur.parentNode === startComment.parentNode) {
    cur.parentNode.insertBefore(endComment, cur.nextSibling);
    return true;
  }

  return false;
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
  }

  return { regionHosts, cellCache };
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
): boolean {
  const host = state.regionHosts.get(regionId);
  if (!host) return false;

  const fileCells = state.cellCache.get(file) ?? new Map<string, HTMLElement>();

  // Before morphing, ensure our cache holds references to any currently attached cells in this host
  const currentWrappers = host.querySelectorAll<HTMLElement>(`.prozen-cell-wrapper[${MARKERS.cellIdAttr}]`);
  for (const el of currentWrappers) {
    const cid = el.getAttribute(MARKERS.cellIdAttr);
    if (cid && el.childNodes.length > 0) {
      fileCells.set(cid, el);
    }
  }
  state.cellCache.set(file, fileCells);

  Idiomorph.morph(host, compiledHtml, {
    morphStyle: "innerHTML",
    callbacks: {
      beforeNodeMorphed(oldNode: Node, newNode: Node) {
        if (
          oldNode.nodeType === 1 &&
          newNode.nodeType === 1 &&
          (oldNode as Element).classList.contains("prozen-cell-wrapper") &&
          (newNode as Element).classList.contains("prozen-cell-wrapper")
        ) {
          const oldCid = (oldNode as Element).getAttribute(MARKERS.cellIdAttr);
          const newCid = (newNode as Element).getAttribute(MARKERS.cellIdAttr);
          if (oldCid && oldCid === newCid && oldNode.childNodes.length > 0) {
            // Update line mapping attribute for scroll sync, then skip morphing children!
            const newLine = (newNode as Element).getAttribute(MARKERS.lineAttr);
            if (newLine) {
              (oldNode as Element).setAttribute(MARKERS.lineAttr, newLine);
            }
            return false;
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

  return true;
}
