import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  type PreviewManifest,
  MANIFEST_VERSION,
  computeCellHash,
  computeInlineHash,
  makeCellId,
  makeInlineId,
  makeRegionId,
} from "@prozen/shared";
import { createQuartoRenderer, renderQuartoChunk } from "../client/src/renderer.ts";
import { hydrateDocument, morphRegion, pandocAutoSlug } from "../client/src/morph.ts";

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

  test("hydrates and independently morphs ALL back-to-back H1/H2/H3 included files across Pandoc --section-divs", () => {
    const win = new Window();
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
      const rExec = makeRegionId("sections/_exec.qmd", 0);
      const rIntro = makeRegionId("sections/_intro.qmd", 0);
      const rRootMethods = makeRegionId("paper.qmd", 0);
      const rClimate = makeRegionId("sections/_methods-climate.qmd", 0);
      const rTrans = makeRegionId("sections/_methods-transmission.qmd", 0);
      const rDisc = makeRegionId("sections/_discussion.qmd", 0);

      // Exact Pandoc `--section-divs` output where each file's region-start is trapped
      // at the bottom of the PREVIOUS <section>!
      win.document.body.innerHTML = `
        <main>
          <!-- prozen:region-start file="sections/_exec.qmd" region="${rExec}" -->
          <section id="sec-exec" class="level1">
            <h1>Executive Summary</h1>
            <p>Exec text.</p>
            <section id="sec-exec-sub" class="level2">
              <h2>Exec Sub</h2>
              <p>Sub text.</p>
              <!-- prozen:region-end file="sections/_exec.qmd" region="${rExec}" -->
              <!-- prozen:region-start file="sections/_intro.qmd" region="${rIntro}" -->
            </section>
          </section>
          <section id="sec-intro" class="level1">
            <h1>Introduction</h1>
            <p>Intro text.</p>
            <!-- prozen:region-end file="sections/_intro.qmd" region="${rIntro}" -->
            <!-- prozen:region-start file="paper.qmd" region="${rRootMethods}" -->
          </section>
          <section id="sec-methods" class="level1">
            <h1>Methods</h1>
            <!-- prozen:region-end file="paper.qmd" region="${rRootMethods}" -->
            <!-- prozen:region-start file="sections/_methods-climate.qmd" region="${rClimate}" -->
            <section id="sec-climate" class="level2">
              <h2>Climate</h2>
              <p>Climate text.</p>
              <!-- prozen:region-end file="sections/_methods-climate.qmd" region="${rClimate}" -->
              <!-- prozen:region-start file="sections/_methods-transmission.qmd" region="${rTrans}" -->
            </section>
            <section id="sec-trans" class="level2">
              <h2>Transmission</h2>
              <p>Trans text.</p>
              <!-- prozen:region-end file="sections/_methods-transmission.qmd" region="${rTrans}" -->
              <!-- prozen:region-start file="sections/_discussion.qmd" region="${rDisc}" -->
            </section>
          </section>
          <section id="sec-discussion" class="level1">
            <h1>Discussion</h1>
            <p>Discussion text.</p>
            <!-- prozen:region-end file="sections/_discussion.qmd" region="${rDisc}" -->
          </section>
        </main>
      `;

      const hydrated = hydrateDocument(win.document as unknown as Document);

      // EVERY single included section (not just the first!) must be hydrated!
      expect(hydrated.regionHosts.has(rExec)).toBe(true);
      expect(hydrated.regionHosts.has(rIntro)).toBe(true);
      expect(hydrated.regionHosts.has(rRootMethods)).toBe(true);
      expect(hydrated.regionHosts.has(rClimate)).toBe(true);
      expect(hydrated.regionHosts.has(rTrans)).toBe(true);
      expect(hydrated.regionHosts.has(rDisc)).toBe(true);

      // Morphing the 2nd, 4th, and 6th included files must update ONLY their own sections
      expect(morphRegion(hydrated, "sections/_intro.qmd", rIntro, "<h1>Intro</h1><p>LIVE INTRO EDIT</p>")).toBe(true);
      expect(morphRegion(hydrated, "sections/_methods-transmission.qmd", rTrans, "<h2>Transmission</h2><p>LIVE TRANS EDIT</p>")).toBe(true);
      expect(morphRegion(hydrated, "sections/_discussion.qmd", rDisc, "<h1>Discussion</h1><p>LIVE DISC EDIT</p>")).toBe(true);

      const text = win.document.body.textContent ?? "";
      expect(text).toContain("Exec text.");
      expect(text).toContain("LIVE INTRO EDIT");
      expect(text).toContain("Climate text.");
      expect(text).toContain("LIVE TRANS EDIT");
      expect(text).toContain("LIVE DISC EDIT");
    } finally {
      Object.assign(globalThis, prevGlobals);
    }
  });

  test("hydrates and independently morphs multi-level includes with continuation prose and sibling headings", () => {
    const win = new Window();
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
      const rClim0 = makeRegionId("sections/_methods-climate.qmd", 0);
      const rTraits = makeRegionId("../paper/sections/_thermal-traits.qmd", 0);
      const rClim1 = makeRegionId("sections/_methods-climate.qmd", 1);
      const rClim2 = makeRegionId("sections/_methods-climate.qmd", 2);
      const rClim3 = makeRegionId("sections/_methods-climate.qmd", 3);

      // Exact Pandoc --section-divs DOM for _methods-climate.qmd (with nested _thermal-traits.qmd)
      win.document.body.innerHTML = `
        <main>
          <section id="sec-methods" class="level1">
            <h1>Methods</h1>
            <!-- prozen:region-start file="sections/_methods-climate.qmd" region="${rClim0}" -->
            <section id="sec-traits" class="level2">
              <h2>Temperature-dependent traits</h2>
              <p>Before table.</p>
              <!-- prozen:region-end file="sections/_methods-climate.qmd" region="${rClim0}" -->
              <!-- prozen:region-start file="../paper/sections/_thermal-traits.qmd" region="${rTraits}" -->
              <div id="tbl-traits"><table><tr><td>Biting rate</td></tr></table></div>
              <!-- prozen:region-end file="../paper/sections/_thermal-traits.qmd" region="${rTraits}" -->
              <!-- prozen:region-start file="sections/_methods-climate.qmd" region="${rClim1}" -->
              <p>Combined in Ross-Macdonald.</p>
              <!-- prozen:region-end file="sections/_methods-climate.qmd" region="${rClim1}" -->
              <!-- prozen:region-start file="sections/_methods-climate.qmd" region="${rClim2}" -->
            </section>
            <section id="sec-damped" class="level2">
              <h2>Damped temperature</h2>
              <p>Damped prose.</p>
              <!-- prozen:region-end file="sections/_methods-climate.qmd" region="${rClim2}" -->
              <!-- prozen:region-start file="sections/_methods-climate.qmd" region="${rClim3}" -->
            </section>
            <section id="sec-habitat" class="level2">
              <h2>Rainfall-driven larval habitat</h2>
              <p>Habitat prose.</p>
              <!-- prozen:region-end file="sections/_methods-climate.qmd" region="${rClim3}" -->
            </section>
          </section>
        </main>
      `;

      const hydrated = hydrateDocument(win.document as unknown as Document);

      expect(hydrated.regionHosts.has(rClim0)).toBe(true);
      expect(hydrated.regionHosts.has(rTraits)).toBe(true);
      expect(hydrated.regionHosts.has(rClim1)).toBe(true);
      expect(hydrated.regionHosts.has(rClim2)).toBe(true);
      expect(hydrated.regionHosts.has(rClim3)).toBe(true);

      // Live-editing the 2nd-level include AND continuation/subsequent sections in _methods-climate.qmd
      expect(morphRegion(hydrated, "../paper/sections/_thermal-traits.qmd", rTraits, "<table><tr><td>UPDATED TRAIT</td></tr></table>")).toBe(true);
      expect(morphRegion(hydrated, "sections/_methods-climate.qmd", rClim1, "<p>UPDATED ROSS-MACDONALD</p>")).toBe(true);
      expect(morphRegion(hydrated, "sections/_methods-climate.qmd", rClim2, "<h2>Damped temperature</h2><p>UPDATED DAMPED</p>")).toBe(true);
      expect(morphRegion(hydrated, "sections/_methods-climate.qmd", rClim3, "<h2>Habitat</h2><p>UPDATED HABITAT</p>")).toBe(true);

      const text = win.document.body.textContent ?? "";
      expect(text).toContain("Before table.");
      expect(text).toContain("UPDATED TRAIT");
      expect(text).toContain("UPDATED ROSS-MACDONALD");
      expect(text).toContain("UPDATED DAMPED");
      expect(text).toContain("UPDATED HABITAT");
    } finally {
      Object.assign(globalThis, prevGlobals);
    }
  });

  test("preserves live reactive OJS inline DOM nodes across prose edits, paragraph splits, and broken backticks", () => {
    const win = new Window();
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
      const file = "ojs-paper.qmd";
      const regionId = makeRegionId(file, 0);
      const inlineId = makeInlineId(computeInlineHash("ojs", "radius"));

      // Simulate Pass-1 HTML AFTER Observable runtime has mounted its reactive output
      // inside Quarto's empty `#ojs-element-id-1` placeholder span!
      win.document.body.innerHTML = `
        <main>
          <!-- prozen:region-start file="${file}" region="${regionId}" -->
          <p>The radius is <span class="prozen-inline" data-prozen-hash="${inlineId}"><span id="ojs-element-id-1"><span class="observablehq">42</span></span></span> meters.</p>
          <!-- prozen:region-end file="${file}" region="${regionId}" -->
        </main>
      `;

      const liveOjsEl = win.document.getElementById("ojs-element-id-1")!;
      expect(liveOjsEl).not.toBeNull();
      (liveOjsEl as unknown as { __ojsInspectorBound: boolean }).__ojsInspectorBound = true;

      const hydrated = hydrateDocument(win.document as unknown as Document);

      // Manifest scraped from static Pass-1 HTML only has the empty OJS placeholder!
      const manifest: PreviewManifest = {
        version: MANIFEST_VERSION,
        rootFile: file,
        projectDir: "/tmp",
        docDir: "/tmp",
        renderedAt: "2026-12-10T00:00:00Z",
        watchedFiles: [file],
        regions: {},
        cells: {},
        inlines: {
          [inlineId]: {
            hash: inlineId,
            html: '<span id="ojs-element-id-1"></span>',
            source: "radius",
          },
        },
        xrefs: {},
        citations: {},
      };
      const md = createQuartoRenderer();

      // Edit 1: edit prose around the inline OJS expression
      const compiled1 = renderQuartoChunk(md, "Updated prose with `{ojs} radius` live value!", {
        manifest,
        file,
        lineOffset: 1,
        cellOccurrences: new Map(),
        inlineOccurrences: new Map(),
        liveCellIds: new Set(),
        unsyncedCount: 0,
      });
      morphRegion(hydrated, file, regionId, compiled1.html);

      expect(win.document.body.textContent).toContain("Updated prose with 42 live value!");
      const after1 = win.document.getElementById("ojs-element-id-1");
      expect(after1).toBe(liveOjsEl);
      expect((after1 as unknown as { __ojsInspectorBound: boolean }).__ojsInspectorBound).toBe(true);

      // Edit 2: split paragraph so the inline OJS expression moves to a new <p>
      const compiled2 = renderQuartoChunk(md, "First paragraph.\n\nSecond paragraph with `{ojs} radius`.", {
        manifest,
        file,
        lineOffset: 1,
        cellOccurrences: new Map(),
        inlineOccurrences: new Map(),
        liveCellIds: new Set(),
        unsyncedCount: 0,
      });
      morphRegion(hydrated, file, regionId, compiled2.html);

      const after2 = win.document.getElementById("ojs-element-id-1");
      expect(after2).toBe(liveOjsEl);
      expect(after2?.textContent).toBe("42");

      // Edit 3: break backtick mid-keystroke, then restore it
      const compiledBroken = renderQuartoChunk(md, "Second paragraph with `{ojs} radius.", {
        manifest,
        file,
        lineOffset: 1,
        cellOccurrences: new Map(),
        inlineOccurrences: new Map(),
        liveCellIds: new Set(),
        unsyncedCount: 0,
      });
      morphRegion(hydrated, file, regionId, compiledBroken.html);
      expect(win.document.getElementById("ojs-element-id-1")).toBeNull();

      const compiledRestored = renderQuartoChunk(md, "Second paragraph with `{ojs} radius`!", {
        manifest,
        file,
        lineOffset: 1,
        cellOccurrences: new Map(),
        inlineOccurrences: new Map(),
        liveCellIds: new Set(),
        unsyncedCount: 0,
      });
      morphRegion(hydrated, file, regionId, compiledRestored.html);

      const restored = win.document.getElementById("ojs-element-id-1");
      expect(restored).toBe(liveOjsEl);
      expect(restored?.textContent).toBe("42");
    } finally {
      Object.assign(globalThis, prevGlobals);
    }
  });

  test("preserves Pandoc <section> DOM node identity, disambiguated auto-IDs, and section numbers across morphs", () => {
    expect(pandocAutoSlug("Why model monoclonal antibodies against malaria?")).toBe(
      "why-model-monoclonal-antibodies-against-malaria",
    );
    expect(pandocAutoSlug("The biology of P. falciparum infection")).toBe(
      "the-biology-of-p.-falciparum-infection",
    );
    expect(pandocAutoSlug("From traits to a thermal R₀")).toBe("from-traits-to-a-thermal-r₀");
    expect(pandocAutoSlug("123 Leading Numbers")).toBe("leading-numbers");
    expect(pandocAutoSlug("!!!")).toBe("section");

    const win = new Window();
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
      const rRoot = makeRegionId("paper.qmd", 0);
      const rDiag = makeRegionId("sections/_appendix-rain.qmd", 0);

      win.document.body.innerHTML = `
        <main>
          <!-- prozen:region-start file="paper.qmd" region="${rRoot}" -->
          <section id="appendix" class="level1 appendix-section">
            <h1 class="appendix-section"><span class="header-section-number">6</span> Appendix</h1>
            <!-- prozen:region-end file="paper.qmd" region="${rRoot}" -->
            <!-- prozen:region-start file="sections/_appendix-rain.qmd" region="${rDiag}" -->
            <section id="sec-rain-app" class="level2">
              <h2 class="anchored" data-anchor-id="sec-rain-app"><span class="header-section-number">6.1</span> Rain model</h2>
              <section id="mcmc-diagnostics-2" class="level3">
                <h3 class="anchored" data-anchor-id="mcmc-diagnostics-2"><span class="header-section-number">6.1.1</span> MCMC diagnostics</h3>
                <p>Original diagnostics.</p>
                <!-- prozen:region-end file="sections/_appendix-rain.qmd" region="${rDiag}" -->
              </section>
            </section>
          </section>
        </main>
      `;

      const origAppendix = win.document.getElementById("appendix")!;
      const origRain = win.document.getElementById("sec-rain-app")!;
      const origMcmc = win.document.getElementById("mcmc-diagnostics-2")!;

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

      // Morph enclosing H1 host (Configuration B): must NOT create duplicate #appendix
      const rootHtml = renderQuartoChunk(md, "# Appendix {.appendix-section}", {
        manifest,
        file: "paper.qmd",
        lineOffset: 1,
        cellOccurrences: new Map(),
        liveCellIds: new Set(),
        unsyncedCount: 0,
      }).html;
      morphRegion(hydrated, "paper.qmd", rRoot, rootHtml);

      expect(win.document.querySelectorAll("#appendix").length).toBe(1);
      expect(win.document.getElementById("appendix")).toBe(origAppendix);
      expect(origAppendix.querySelector("h1 .header-section-number")?.textContent).toBe("6");

      // Morph nested H2 + disambiguated H3 (`mcmc-diagnostics-2`)
      const diagHtml = renderQuartoChunk(
        md,
        "## Rain model {#sec-rain-app}\n\n### MCMC diagnostics\n\nUpdated diagnostics.",
        {
          manifest,
          file: "sections/_appendix-rain.qmd",
          lineOffset: 1,
          cellOccurrences: new Map(),
          liveCellIds: new Set(),
          unsyncedCount: 0,
        },
      ).html;
      morphRegion(hydrated, "sections/_appendix-rain.qmd", rDiag, diagHtml);

      expect(win.document.getElementById("sec-rain-app")).toBe(origRain);
      expect(win.document.getElementById("mcmc-diagnostics-2")).toBe(origMcmc);
      expect(origMcmc.isConnected).toBe(true);
      expect(origMcmc.querySelector("h3 .header-section-number")?.textContent).toBe("6.1.1");
      expect(origMcmc.textContent).toContain("Updated diagnostics.");
    } finally {
      Object.assign(globalThis, prevGlobals);
    }
  });
});
