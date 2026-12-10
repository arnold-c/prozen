/**
 * Live Quarto TOC sidebar (`nav.toc-active[role="doc-toc"]`) scrollspy and
 * folding/unfolding reconciler.
 *
 * Quarto's built-in `quarto.js` caches `<section>` DOM references once on
 * `DOMContentLoaded` and computes positions with `section.offsetTop`. If a heading
 * is deleted/re-typed mid-edit, or if layout changes occur during live morphing,
 * stale detached references (`offsetTop === 0`) or positioned ancestors can freeze
 * the sidebar's active highlight and subsection collapse state.
 *
 * This reconciler resolves TOC targets live from the current DOM on every frame
 * after scroll/resize/morph, measures true viewport-relative coordinates via
 * `getBoundingClientRect() + scrollY`, and mirrors Quarto's exact active-link and
 * `ul.collapse` folding rules.
 */

const DEFAULT_SECTION_MARGIN = 200;

function resolveTocTarget(doc: Document, link: HTMLAnchorElement): HTMLElement | null {
  const raw = link.getAttribute("data-scroll-target");
  if (!raw) return null;

  let target = raw;
  try {
    target = decodeURI(raw);
  } catch {
    // Keep raw target if URI decoding fails on a malformed percent-sequence
  }

  if (target.startsWith("#")) {
    return doc.getElementById(target.slice(1));
  }
  try {
    return doc.querySelector<HTMLElement>(target);
  } catch {
    return null;
  }
}

function getElementDocumentTop(el: HTMLElement, scrollY: number): number | null {
  if (!el.isConnected) return null;

  if (typeof el.getBoundingClientRect === "function") {
    const rect = el.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) {
      return rect.top + scrollY;
    }

    // Fallback to the section's first heading in case a wrapper has no direct box
    const heading = el.querySelector<HTMLElement>("h1, h2, h3, h4, h5, h6");
    if (heading && typeof heading.getBoundingClientRect === "function") {
      const hRect = heading.getBoundingClientRect();
      if (hRect.width > 0 || hRect.height > 0) {
        return hRect.top + scrollY;
      }
    }
  }

  return null;
}

function prevSiblingIsActiveLink(el: Element): boolean {
  const sibling = el.previousElementSibling;
  return Boolean(sibling && sibling.tagName === "A" && sibling.classList.contains("active"));
}

function walkTocCollapse(el: Element, depth: number, tocOpenDepth: number): boolean {
  let nextDepth = depth;
  if (el.tagName === "UL") {
    nextDepth += 1;
  }

  const isActiveNode = el.tagName === "A" && el.classList.contains("active");
  let hasActiveChild = false;
  for (const child of Array.from(el.children)) {
    if (walkTocCollapse(child, nextDepth, tocOpenDepth)) {
      hasActiveChild = true;
    }
  }

  if (el.tagName === "UL") {
    const shouldCollapse =
      (tocOpenDepth === -1 && nextDepth > 1) ||
      !(nextDepth <= tocOpenDepth || hasActiveChild || prevSiblingIsActiveLink(el));

    if (shouldCollapse) {
      if (!el.classList.contains("collapse")) {
        el.classList.add("collapse");
      }
    } else if (el.classList.contains("collapse")) {
      el.classList.remove("collapse");
    }
  }

  return hasActiveChild || isActiveNode;
}

export interface SyncQuartoTocOptions {
  sectionMargin?: number;
}

/**
 * Reconcile the active TOC link and nested `ul.collapse` folding state in `doc`
 * against the current scroll position and live DOM section positions.
 */
export function syncQuartoToc(
  doc: Document,
  win: Window = window,
  options?: SyncQuartoTocOptions,
): HTMLAnchorElement | null {
  const tocEl = doc.querySelector<HTMLElement>('nav.toc-active[role="doc-toc"]');
  if (!tocEl) return null;

  const tocLinks = Array.from(tocEl.querySelectorAll<HTMLAnchorElement>("a[data-scroll-target]"));
  if (tocLinks.length === 0) return null;

  const scrollY =
    typeof win.scrollY === "number"
      ? win.scrollY
      : typeof win.pageYOffset === "number"
        ? win.pageYOffset
        : doc.documentElement?.scrollTop ?? 0;

  const liveEntries: Array<{ index: number; link: HTMLAnchorElement; top: number }> = [];
  for (let i = 0; i < tocLinks.length; i++) {
    const link = tocLinks[i]!;
    const target = resolveTocTarget(doc, link);
    if (!target) continue;
    const top = getElementDocumentTop(target, scrollY);
    if (top === null) continue;
    liveEntries.push({ index: i, link, top });
  }

  if (liveEntries.length === 0) return null;

  const margin = options?.sectionMargin ?? DEFAULT_SECTION_MARGIN;
  const innerHeight = win.innerHeight ?? doc.documentElement?.clientHeight ?? 0;
  const docHeight = Math.max(
    doc.body?.scrollHeight ?? 0,
    doc.body?.offsetHeight ?? 0,
    doc.documentElement?.scrollHeight ?? 0,
  );

  let activeIndex = liveEntries[0]!.index;

  if (scrollY > 0 && docHeight > innerHeight && innerHeight + scrollY >= docHeight - 2) {
    activeIndex = liveEntries[liveEntries.length - 1]!.index;
  } else {
    for (let i = liveEntries.length - 1; i >= 0; i--) {
      if (scrollY >= liveEntries[i]!.top - margin) {
        activeIndex = liveEntries[i]!.index;
        break;
      }
    }
  }

  const targetLink = tocLinks[activeIndex]!;
  let activeChanged = false;
  let hadPrevActive = false;

  for (let i = 0; i < tocLinks.length; i++) {
    const link = tocLinks[i]!;
    const isActive = link.classList.contains("active");
    if (isActive) hadPrevActive = true;
    if (i === activeIndex) {
      if (!isActive) {
        link.classList.add("active");
        activeChanged = true;
      }
    } else if (isActive) {
      link.classList.remove("active");
      activeChanged = true;
    }
  }

  const tocOpenDepthStr = tocEl.getAttribute("data-toc-expanded");
  const parsedDepth = tocOpenDepthStr !== null && tocOpenDepthStr !== "" ? Number(tocOpenDepthStr) : 1;
  const tocOpenDepth = Number.isFinite(parsedDepth) ? parsedDepth : 1;
  walkTocCollapse(tocEl, 0, tocOpenDepth);

  if (activeChanged && hadPrevActive && typeof CustomEvent !== "undefined") {
    try {
      win.dispatchEvent(
        new CustomEvent("quarto-sectionChanged", {
          detail: {},
          bubbles: true,
          cancelable: false,
          composed: false,
        }),
      );
    } catch {
      // Ignore synthetic event errors in minimal test windows
    }
  }

  return targetLink;
}

export class ProzenTocSync {
  private readonly doc: Document;
  private readonly win: Window;
  private rafId: number | null = null;
  private mounted = false;

  private readonly onScrollOrResize = (): void => {
    this.scheduleSync();
  };

  constructor(doc: Document, win: Window = window) {
    this.doc = doc;
    this.win = win;
  }

  public mount(): void {
    if (this.mounted) return;
    this.mounted = true;
    this.win.addEventListener("scroll", this.onScrollOrResize, { passive: true });
    this.doc.addEventListener("scroll", this.onScrollOrResize, { passive: true });
    this.win.addEventListener("resize", this.onScrollOrResize, { passive: true });
    this.win.addEventListener("hashchange", this.onScrollOrResize, { passive: true });
    this.scheduleSync();
  }

  public scheduleSync(): void {
    if (this.rafId !== null) return;
    const raf = this.win.requestAnimationFrame?.bind(this.win);
    if (raf) {
      this.rafId = raf(() => {
        this.rafId = null;
        this.syncNow();
      });
    } else {
      this.syncNow();
    }
  }

  public syncNow(): void {
    syncQuartoToc(this.doc, this.win);
  }

  public destroy(): void {
    if (!this.mounted) return;
    this.mounted = false;
    if (this.rafId !== null) {
      this.win.cancelAnimationFrame?.(this.rafId);
      this.rafId = null;
    }
    this.win.removeEventListener("scroll", this.onScrollOrResize);
    this.doc.removeEventListener("scroll", this.onScrollOrResize);
    this.win.removeEventListener("resize", this.onScrollOrResize);
    this.win.removeEventListener("hashchange", this.onScrollOrResize);
  }
}
