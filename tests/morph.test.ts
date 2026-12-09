import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  type PreviewManifest,
  MANIFEST_VERSION,
  computeCellHash,
  makeCellId,
  makeRegionId,
} from "@prozen/shared";
import { createQuartoRenderer, renderQuartoChunk } from "../client/src/renderer.ts";
import { hydrateDocument, morphRegion } from "../client/src/morph.ts";

describe("DOM hydration & surgical morphing", () => {
  test("preserves exact live plot DOM node identity across prose edits and Pandoc section-div boundaries", () => {
    const win = new Window();
    // Idiomorph checks global Node/Element/document when running in browser-like environments
    const domGlobals = [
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
    ] as const;

    const prevGlobals: Record<string, unknown> = {};
    for (const key of domGlobals) {
      prevGlobals[key] = (globalThis as Record<string, unknown>)[key];
      (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
    }

    try {
      const file = "sections/_results.qmd";
      const regionId = makeRegionId(file, 0);
      const cellHash = computeCellHash("{julia}", "plot_interactive()");
      const cellId = makeCellId(cellHash, 0);

      // Note: <!-- prozen:region-end --> is intentionally nested inside <section>
      // to simulate Pandoc --section-divs output!
      win.document.body.innerHTML = `
        <main>
          <!-- prozen:region-start file="${file}" region="${regionId}" -->
          <section id="sec-results">
            <h2>Results</h2>
            <p>Original prose paragraph.</p>
            <!-- prozen:cell-start id="${cellId}" -->
            <div class="plotly-widget" data-state="zoomed"><svg id="live-svg"><circle r="5"/></svg></div>
            <!-- prozen:cell-end id="${cellId}" -->
            <p>Trailing text.</p>
            <!-- prozen:region-end file="${file}" region="${regionId}" -->
          </section>
        </main>
      `;

      const originalSvg = win.document.getElementById("live-svg")!;
      expect(originalSvg).not.toBeNull();
      // Attach custom expando state simulating live Plotly/JS instance state
      (originalSvg as unknown as { __plotlyZoomState: number }).__plotlyZoomState = 42;

      const hydrated = hydrateDocument(win.document as unknown as Document);
      expect(hydrated.regionHosts.has(regionId)).toBe(true);
      expect(hydrated.cellCache.get(file)?.has(cellId)).toBe(true);

      const manifest: PreviewManifest = {
        version: MANIFEST_VERSION,
        rootFile: "paper.qmd",
        projectDir: "/tmp",
        docDir: "/tmp",
        renderedAt: "2026-12-09T00:00:00Z",
        watchedFiles: [file],
        regions: {},
        cells: {},
        inlines: {},
        xrefs: {},
        citations: {},
      };
      const md = createQuartoRenderer();

      // Edit 1: update prose around the cell
      const edited1 = [
        "## Updated Results",
        "",
        "Freshly typed prose paragraph with **bold** text!",
        "",
        "```{julia}",
        "plot_interactive()",
        "```",
        "",
        "New concluding sentence.",
      ].join("\n");

      const compiled1 = renderQuartoChunk(md, edited1, {
        manifest,
        file,
        lineOffset: 1,
        cellOccurrences: new Map(),
        liveCellIds: new Set([cellId]),
        unsyncedCount: 0,
      });

      const ok1 = morphRegion(hydrated, file, regionId, compiled1.html);
      expect(ok1).toBe(true);

      // Verify prose updated AND exact SVG DOM node reference survived untouched!
      expect(win.document.body.textContent).toContain("Freshly typed prose paragraph");
      const afterSvg1 = win.document.getElementById("live-svg");
      expect(afterSvg1).toBe(originalSvg);
      expect((afterSvg1 as unknown as { __plotlyZoomState: number }).__plotlyZoomState).toBe(42);

      // Edit 2: simulate mid-keystroke broken code fence (cell temporarily disappears)
      const broken = "## Updated Results\n\nStill typing...\n";
      const compiledBroken = renderQuartoChunk(md, broken, {
        manifest,
        file,
        lineOffset: 1,
        cellOccurrences: new Map(),
        liveCellIds: new Set([cellId]),
        unsyncedCount: 0,
      });
      morphRegion(hydrated, file, regionId, compiledBroken.html);
      expect(win.document.getElementById("live-svg")).toBeNull();

      // Edit 3: fence fixed on next keystroke — exact cached live SVG node is restored!
      const compiledRestored = renderQuartoChunk(md, edited1, {
        manifest,
        file,
        lineOffset: 1,
        cellOccurrences: new Map(),
        liveCellIds: new Set([cellId]),
        unsyncedCount: 0,
      });
      morphRegion(hydrated, file, regionId, compiledRestored.html);

      const restoredSvg = win.document.getElementById("live-svg");
      expect(restoredSvg).toBe(originalSvg);
      expect((restoredSvg as unknown as { __plotlyZoomState: number }).__plotlyZoomState).toBe(42);
    } finally {
      Object.assign(globalThis, prevGlobals);
    }
  });
});
