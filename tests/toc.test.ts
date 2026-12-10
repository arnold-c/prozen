import { describe, expect, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import {
  type PreviewManifest,
  MANIFEST_VERSION,
  makeRegionId,
} from "@prozen/shared";
import { hydrateDocument, morphRegion } from "../client/src/morph.ts";
import { createQuartoRenderer, renderQuartoChunk } from "../client/src/renderer.ts";
import { ProzenTocSync, syncQuartoToc } from "../client/src/toc.ts";

const DOM_GLOBALS = [
  "window",
  "document",
  "Document",
  "DOMParser",
  "Node",
  "Element",
  "HTMLElement",
  "HTMLHeadElement",
  "HTMLBodyElement",
  "HTMLHtmlElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLOptionElement",
  "HTMLSelectElement",
  "HTMLTemplateElement",
  "DocumentFragment",
  "Comment",
  "Text",
  "SVGElement",
  "CustomEvent",
] as const;

function withDom<T>(fn: (win: HappyWindow) => T): T {
  const win = new HappyWindow();
  const prev: Record<string, unknown> = {};
  for (const key of DOM_GLOBALS) {
    prev[key] = (globalThis as Record<string, unknown>)[key];
    (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
  }
  try {
    return fn(win);
  } finally {
    Object.assign(globalThis, prev);
  }
}

function mockLayout(
  win: HappyWindow,
  positions: Record<string, number>,
  scrollState: { scrollY: number; innerHeight: number; docHeight: number },
): void {
  Object.defineProperty(win, "scrollY", {
    configurable: true,
    get: () => scrollState.scrollY,
  });
  Object.defineProperty(win, "pageYOffset", {
    configurable: true,
    get: () => scrollState.scrollY,
  });
  Object.defineProperty(win, "innerHeight", {
    configurable: true,
    get: () => scrollState.innerHeight,
  });
  Object.defineProperty(win.document.body, "scrollHeight", {
    configurable: true,
    get: () => scrollState.docHeight,
  });
  Object.defineProperty(win.document.body, "offsetHeight", {
    configurable: true,
    get: () => scrollState.docHeight,
  });

  const attachRects = () => {
    for (const [id, docTop] of Object.entries(positions)) {
      const el = win.document.getElementById(id);
      if (!el) continue;
      (el as unknown as HTMLElement).getBoundingClientRect = () =>
        ({
          top: docTop - scrollState.scrollY,
          bottom: docTop - scrollState.scrollY + 300,
          left: 0,
          right: 800,
          width: 800,
          height: 300,
          x: 0,
          y: docTop - scrollState.scrollY,
          toJSON: () => ({}),
        }) as DOMRect;
    }
  };
  attachRects();
}

describe("Quarto TOC sidebar reactivity & folding", () => {
  test("tracks active heading and folds/unfolds nested TOC lists across scroll and live region morphs", () => {
    withDom((win) => {
      const rExec = makeRegionId("sections/_exec.qmd", 0);
      const rSetting = makeRegionId("sections/_setting.qmd", 0);
      const rRootMethods = makeRegionId("paper.qmd", 0);
      const rClimate = makeRegionId("sections/_methods-climate.qmd", 0);
      const rRefs = makeRegionId("paper.qmd", 1);

      win.document.body.innerHTML = `
        <div id="quarto-sidebar-toc-left" class="sidebar toc-left">
          <nav id="TOC" role="doc-toc" class="toc-active">
            <h2 id="toc-title">Contents</h2>
            <ul id="toc-root" class="collapse">
              <li>
                <a href="#sec-exec" id="toc-sec-exec" class="nav-link active" data-scroll-target="#sec-exec">Executive summary</a>
                <ul id="toc-sub-exec" class="collapse">
                  <li><a href="#sec-exec-data" id="toc-sec-exec-data" class="nav-link" data-scroll-target="#sec-exec-data">Data overview</a></li>
                </ul>
              </li>
              <li>
                <a href="#sec-setting" id="toc-sec-setting" class="nav-link" data-scroll-target="#sec-setting">Study setting</a>
                <ul id="toc-sub-setting" class="collapse">
                  <li><a href="#chimoio" id="toc-chimoio" class="nav-link" data-scroll-target="#chimoio">Chimoio</a></li>
                  <li><a href="#population" id="toc-population" class="nav-link" data-scroll-target="#population">Population</a></li>
                </ul>
              </li>
              <li>
                <a href="#sec-methods" id="toc-sec-methods" class="nav-link" data-scroll-target="#sec-methods">Methods</a>
                <ul id="toc-sub-methods" class="collapse">
                  <li><a href="#sec-damped" id="toc-sec-damped" class="nav-link" data-scroll-target="#sec-damped">Damped temperature</a></li>
                </ul>
              </li>
              <li>
                <a href="#references" id="toc-references" class="nav-link" data-scroll-target="#references">References</a>
              </li>
            </ul>
          </nav>
        </div>
        <main class="content" id="quarto-document-content">
          <!-- prozen:region-start file="sections/_exec.qmd" region="${rExec}" -->
          <section id="sec-exec" class="level1 unnumbered">
            <h1 class="unnumbered">Executive summary</h1>
            <p>Summary intro.</p>
            <section id="sec-exec-data" class="level2 unnumbered">
              <h2 class="unnumbered anchored" data-anchor-id="sec-exec-data">Data overview</h2>
              <p>Data prose.</p>
              <!-- prozen:region-end file="sections/_exec.qmd" region="${rExec}" -->
              <!-- prozen:region-start file="sections/_setting.qmd" region="${rSetting}" -->
            </section>
          </section>
          <section id="sec-setting" class="level1">
            <h1><span class="header-section-number">2</span> Study setting</h1>
            <section id="chimoio" class="level2">
              <h2 class="anchored" data-anchor-id="chimoio"><span class="header-section-number">2.1</span> Chimoio</h2>
              <p>Chimoio prose.</p>
            </section>
            <section id="population" class="level2">
              <h2 class="anchored" data-anchor-id="population"><span class="header-section-number">2.2</span> Population</h2>
              <p>Population prose.</p>
              <!-- prozen:region-end file="sections/_setting.qmd" region="${rSetting}" -->
              <!-- prozen:region-start file="paper.qmd" region="${rRootMethods}" -->
            </section>
          </section>
          <section id="sec-methods" class="level1">
            <h1><span class="header-section-number">3</span> Methods</h1>
            <!-- prozen:region-end file="paper.qmd" region="${rRootMethods}" -->
            <!-- prozen:region-start file="sections/_methods-climate.qmd" region="${rClimate}" -->
            <section id="sec-damped" class="level2">
              <h2 class="anchored" data-anchor-id="sec-damped"><span class="header-section-number">3.1</span> Damped temperature</h2>
              <p>Damped prose.</p>
              <!-- prozen:region-end file="sections/_methods-climate.qmd" region="${rClimate}" -->
              <!-- prozen:region-start file="paper.qmd" region="${rRefs}" -->
            </section>
          </section>
          <section id="references" class="level1 unnumbered">
            <h1 class="unnumbered">References</h1>
            <div id="refs"><div id="ref-ferrao2017" class="csl-entry">Ferrao 2017</div></div>
            <!-- prozen:region-end file="paper.qmd" region="${rRefs}" -->
          </section>
        </main>
      `;

      // Capture exact <section> DOM node references the way Quarto's quarto.js does on DOMContentLoaded
      const quartoCachedSections = [
        "sec-exec",
        "sec-exec-data",
        "sec-setting",
        "chimoio",
        "population",
        "sec-methods",
        "sec-damped",
        "references",
      ].map((id) => win.document.getElementById(id)!);

      const hydrated = hydrateDocument(win.document as unknown as Document);
      const md = createQuartoRenderer();
      const manifest: PreviewManifest = {
        version: MANIFEST_VERSION,
        rootFile: "paper.qmd",
        projectDir: "/tmp",
        docDir: "/tmp",
        renderedAt: "2026-12-10T00:00:00Z",
        watchedFiles: [],
        regions: {},
        cells: {},
        inlines: {},
        xrefs: {},
        citations: {},
      };

      // Live-morph EVERY included file and root chunk (including auto-slugged headings and #refs!)
      const render = (file: string, src: string) =>
        renderQuartoChunk(md, src, {
          manifest,
          file,
          lineOffset: 1,
          cellOccurrences: new Map(),
          liveCellIds: new Set(),
          unsyncedCount: 0,
        }).html;

      morphRegion(
        hydrated,
        "sections/_setting.qmd",
        rSetting,
        render(
          "sections/_setting.qmd",
          "# Study setting {#sec-setting}\n\n## Chimoio\n\nEdited Chimoio.\n\n## Population\n\nEdited pop.",
        ),
      );
      morphRegion(
        hydrated,
        "paper.qmd",
        rRootMethods,
        render("paper.qmd", "# Methods {#sec-methods}"),
      );
      morphRegion(
        hydrated,
        "sections/_methods-climate.qmd",
        rClimate,
        render("sections/_methods-climate.qmd", "## Damped temperature {#sec-damped}\n\nEdited damped."),
      );
      morphRegion(
        hydrated,
        "paper.qmd",
        rRefs,
        render("paper.qmd", "# References {.unnumbered}\n\n::: {#refs}\n:::"),
      );

      // 1. Every single <section> cached by quarto.js MUST remain connected with identical DOM identity!
      for (const origSec of quartoCachedSections) {
        expect(origSec.isConnected).toBe(true);
        expect(win.document.getElementById(origSec.id)).toBe(origSec);
      }
      // 2. Enclosing section (`#sec-methods`) must NOT have duplicate IDs, and #refs stays intact!
      expect(win.document.querySelectorAll("#sec-methods").length).toBe(1);
      expect(win.document.getElementById("ref-ferrao2017")?.textContent).toContain("Ferrao 2017");

      // 3. Now scroll through the morphed document and verify active link + subsection folding/unfolding!
      const positions: Record<string, number> = {
        "sec-exec": 200,
        "sec-exec-data": 600,
        "sec-setting": 1200,
        chimoio: 1600,
        population: 2100,
        "sec-methods": 2800,
        "sec-damped": 3200,
        references: 4000,
      };
      const scrollState = { scrollY: 0, innerHeight: 900, docHeight: 4600 };
      mockLayout(win, positions, scrollState);

      const subExec = win.document.getElementById("toc-sub-exec")!;
      const subSetting = win.document.getElementById("toc-sub-setting")!;
      const subMethods = win.document.getElementById("toc-sub-methods")!;

      // Top of page: Executive summary active, its sub-list unfolded, others folded
      syncQuartoToc(win.document as unknown as Document, win as unknown as Window);
      expect(win.document.getElementById("toc-sec-exec")!.classList.contains("active")).toBe(true);
      expect(subExec.classList.contains("collapse")).toBe(false);
      expect(subSetting.classList.contains("collapse")).toBe(true);
      expect(subMethods.classList.contains("collapse")).toBe(true);

      // Scroll into Chimoio (auto-slugged H2 inside morphed _setting.qmd):
      // Chimoio active, Study setting unfolds, Executive summary folds!
      scrollState.scrollY = 1500;
      syncQuartoToc(win.document as unknown as Document, win as unknown as Window);
      expect(win.document.getElementById("toc-chimoio")!.classList.contains("active")).toBe(true);
      expect(win.document.getElementById("toc-sec-exec")!.classList.contains("active")).toBe(false);
      expect(subExec.classList.contains("collapse")).toBe(true);
      expect(subSetting.classList.contains("collapse")).toBe(false);
      expect(subMethods.classList.contains("collapse")).toBe(true);

      // Scroll into Damped temperature (inside Methods):
      // Damped active, Methods unfolds, Study setting folds!
      scrollState.scrollY = 3100;
      syncQuartoToc(win.document as unknown as Document, win as unknown as Window);
      expect(win.document.getElementById("toc-sec-damped")!.classList.contains("active")).toBe(true);
      expect(subSetting.classList.contains("collapse")).toBe(true);
      expect(subMethods.classList.contains("collapse")).toBe(false);

      // Scroll to bottom of page: References active, all subsections folded
      scrollState.scrollY = 3700;
      syncQuartoToc(win.document as unknown as Document, win as unknown as Window);
      expect(win.document.getElementById("toc-references")!.classList.contains("active")).toBe(true);
      expect(subMethods.classList.contains("collapse")).toBe(true);

      // Scroll back up to Executive summary: remains reactive in reverse!
      scrollState.scrollY = 50;
      syncQuartoToc(win.document as unknown as Document, win as unknown as Window);
      expect(win.document.getElementById("toc-sec-exec")!.classList.contains("active")).toBe(true);
      expect(subExec.classList.contains("collapse")).toBe(false);
    });
  });

  test("stays reactive even if a heading is temporarily deleted mid-edit, and respects data-toc-expanded", () => {
    withDom((win) => {
      const rSetting = makeRegionId("sections/_setting.qmd", 0);

      win.document.body.innerHTML = `
        <nav id="TOC" role="doc-toc" class="toc-active">
          <ul class="collapse">
            <li><a href="#sec-intro" id="toc-intro" class="nav-link active" data-scroll-target="#sec-intro">Intro</a></li>
            <li>
              <a href="#sec-setting" id="toc-setting" class="nav-link" data-scroll-target="#sec-setting">Setting</a>
              <ul id="toc-sub-setting" class="collapse">
                <li><a href="#chimoio" id="toc-chimoio" class="nav-link" data-scroll-target="#chimoio">Chimoio</a></li>
              </ul>
            </li>
            <li><a href="#sec-end" id="toc-end" class="nav-link" data-scroll-target="#sec-end">End</a></li>
          </ul>
        </nav>
        <main>
          <section id="sec-intro" class="level1"><h1>Intro</h1></section>
          <!-- prozen:region-start file="sections/_setting.qmd" region="${rSetting}" -->
          <section id="sec-setting" class="level1">
            <h1>Setting</h1>
            <section id="chimoio" class="level2"><h2>Chimoio</h2><p>Text</p></section>
            <!-- prozen:region-end file="sections/_setting.qmd" region="${rSetting}" -->
          </section>
          <section id="sec-end" class="level1"><h1>End</h1></section>
        </main>
      `;

      const origChimoio = win.document.getElementById("chimoio")!;
      const hydrated = hydrateDocument(win.document as unknown as Document);

      const positions: Record<string, number> = {
        "sec-intro": 100,
        "sec-setting": 900,
        chimoio: 1400,
        "sec-end": 2200,
      };
      const scrollState = { scrollY: 100, innerHeight: 800, docHeight: 3000 };
      mockLayout(win, positions, scrollState);

      // Mid-keystroke: user temporarily removes `## Chimoio` heading completely
      morphRegion(hydrated, "sections/_setting.qmd", rSetting, "<h1>Setting</h1><p>Typing...</p>");
      expect(origChimoio.isConnected).toBe(false);

      // Sidebar must STILL remain reactive (not freeze on the detached #chimoio!)
      syncQuartoToc(win.document as unknown as Document, win as unknown as Window);
      expect(win.document.getElementById("toc-intro")!.classList.contains("active")).toBe(true);

      scrollState.scrollY = 850;
      syncQuartoToc(win.document as unknown as Document, win as unknown as Window);
      expect(win.document.getElementById("toc-setting")!.classList.contains("active")).toBe(true);
      expect(win.document.getElementById("toc-sub-setting")!.classList.contains("collapse")).toBe(false);

      // User finishes re-typing `## Chimoio`: exact original Pass-1 <section id="chimoio"> node is restored!
      morphRegion(
        hydrated,
        "sections/_setting.qmd",
        rSetting,
        "<h1>Setting</h1><h2>Chimoio</h2><p>Restored.</p>",
      );
      expect(win.document.getElementById("chimoio")).toBe(origChimoio);
      expect(origChimoio.isConnected).toBe(true);

      // Re-attach mock layout rect on restored section and verify scroll tracking resumes on #chimoio
      mockLayout(win, positions, scrollState);
      scrollState.scrollY = 1350;
      const tocSync = new ProzenTocSync(win.document as unknown as Document, win as unknown as Window);
      tocSync.syncNow();
      expect(win.document.getElementById("toc-chimoio")!.classList.contains("active")).toBe(true);

      // Verify `data-toc-expanded="2"` keeps depth-2 sublists expanded even when inactive
      win.document.getElementById("TOC")!.setAttribute("data-toc-expanded", "2");
      scrollState.scrollY = 50;
      tocSync.syncNow();
      expect(win.document.getElementById("toc-intro")!.classList.contains("active")).toBe(true);
      expect(win.document.getElementById("toc-sub-setting")!.classList.contains("collapse")).toBe(false);
      tocSync.destroy();
    });
  });
});
