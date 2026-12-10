import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  type PreviewManifest,
  MANIFEST_VERSION,
  MARKERS,
  Y,
  awarenessProtocol,
  computeCellHash,
  getOrCreateFileText,
  makeCellId,
  makeRegionId,
} from "@prozen/shared";
import { ProzenBlockEditor } from "../client/src/editor.ts";
import { hydrateDocument, morphRegion } from "../client/src/morph.ts";
import { annotatePass1Region } from "../client/src/pass1-annotate.ts";
import {
  createQuartoRenderer,
  extractEditableBlockMaps,
  renderQuartoChunk,
} from "../client/src/renderer.ts";

function makeManifest(): PreviewManifest {
  return {
    version: MANIFEST_VERSION,
    rootFile: "paper.qmd",
    projectDir: "/tmp",
    docDir: "/tmp",
    renderedAt: "2026-12-10T00:00:00Z",
    watchedFiles: ["sections/_intro.qmd"],
    regions: {},
    cells: {},
    inlines: {},
    xrefs: {},
    citations: {},
  };
}

describe("Block mapping, active editor slot rendering, Pass-1 annotation, and DOM preservation", () => {
  test("renderer annotates prose blocks with line ranges, skips executable cells, and places editor slot accurately", () => {
    const md = createQuartoRenderer();
    const file = "sections/_intro.qmd";
    const cellHash = computeCellHash("{julia}", "plot(1:10)");
    const cellId = makeCellId(cellHash, 0);

    const chunk = [
      "# Introduction {#sec-intro}",
      "",
      "First paragraph text.",
      "",
      "```{julia}",
      "plot(1:10)",
      "```",
      "",
      "::: {.callout-note title=\"Note\"}",
      "Inside callout paragraph.",
      ":::",
      "",
      "| A | B |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      ": Table caption {#tbl-demo}",
    ].join("\n");

    const blocks = extractEditableBlockMaps(md, chunk, 1, file);
    expect(blocks.map((b) => [b.tag, b.startLine, b.endLine])).toEqual([
      ["h1", 1, 2],
      ["p", 3, 4],
      ["p", 10, 11],
      ["table", 13, 18],
    ]);

    // Render with activeEdit on the callout inner paragraph (line 10..11)
    const res = renderQuartoChunk(md, chunk, {
      manifest: makeManifest(),
      file,
      lineOffset: 1,
      lineEnd: 17,
      cellOccurrences: new Map(),
      liveCellIds: new Set([cellId]),
      activeEdit: { file, startLine: 10, endLine: 11, isEmpty: false },
      unsyncedCount: 0,
    });

    // Editor slot appears INSIDE callout body right before the callout paragraph!
    const calloutBodyIdx = res.html.indexOf("callout-body-container");
    const slotIdx = res.html.indexOf(`id="${MARKERS.editorSlotId}"`);
    const targetIdx = res.html.indexOf(`${MARKERS.editingTargetAttr}="true"`);
    expect(calloutBodyIdx).toBeGreaterThan(-1);
    expect(slotIdx).toBeGreaterThan(calloutBodyIdx);
    expect(targetIdx).toBeGreaterThan(slotIdx);

    // Executable cell wrapper must NOT be marked editable
    expect(res.html).toContain(`class="prozen-cell-wrapper"`);
    expect(res.html).not.toMatch(/prozen-cell-wrapper[^>]*data-prozen-editable/);

    // Empty edit range still keeps the editor slot mounted without hiding neighbors
    const emptyRes = renderQuartoChunk(md, "# Introduction\n\n\nNext paragraph.", {
      manifest: makeManifest(),
      file,
      lineOffset: 1,
      lineEnd: 4,
      cellOccurrences: new Map(),
      liveCellIds: new Set(),
      activeEdit: { file, startLine: 3, endLine: 4, isEmpty: true },
      unsyncedCount: 0,
    });
    expect(emptyRes.html).toContain(`id="${MARKERS.editorSlotId}"`);
    expect(emptyRes.html).not.toContain(`${MARKERS.editingTargetAttr}="true"`);
  });

  test("morphRegion preserves exact active editor slot AND live cell DOM nodes across keystrokes", () => {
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
      const file = "sections/_intro.qmd";
      const regionId = makeRegionId(file, 0);
      const cellHash = computeCellHash("{julia}", "draw_plot()");
      const cellId = makeCellId(cellHash, 0);

      win.document.body.innerHTML = `
        <main>
          <!-- prozen:region-start file="${file}" region="${regionId}" -->
          <section id="sec-intro">
            <h1>Intro</h1>
            <p>Original text.</p>
            <!-- prozen:cell-start id="${cellId}" -->
            <div class="plot-box"><svg id="live-plot"></svg></div>
            <!-- prozen:cell-end id="${cellId}" -->
            <div class="callout callout-note">
              <div class="callout-header"><div class="callout-title-container">Note</div></div>
              <div class="callout-body-container"><p>Callout prose.</p></div>
            </div>
            <!-- prozen:region-end file="${file}" region="${regionId}" -->
          </section>
        </main>
      `;

      const hydrated = hydrateDocument(win.document as unknown as Document);
      const liveSvg = win.document.getElementById("live-plot")!;
      const md = createQuartoRenderer();

      const rawQmd = [
        "# Intro",
        "",
        "Original text.",
        "",
        "```{julia}",
        "draw_plot()",
        "```",
        "",
        "::: {.callout-note title=\"Note\"}",
        "Callout prose.",
        ":::",
      ].join("\n");

      // 1. Non-destructive Pass-1 annotation tags prose blocks and skips cell + callout header
      const host = hydrated.regionHosts.get(regionId)!;
      const count = annotatePass1Region(host, md, file, regionId, rawQmd, 1);
      expect(count).toBe(3); // h1, p("Original text."), p("Callout prose.")

      const editableEls = Array.from(host.querySelectorAll(`[${MARKERS.editableAttr}="true"]`));
      expect(editableEls.map((el) => [el.tagName.toLowerCase(), el.getAttribute(MARKERS.lineAttr)])).toEqual([
        ["h1", "1"],
        ["p", "3"],
        ["p", "10"],
      ]);

      // 2. Mount a live editor slot element and morph repeatedly as user types
      const editorSlot = win.document.createElement("div") as unknown as HTMLElement;
      editorSlot.id = MARKERS.editorSlotId;
      editorSlot.className = "prozen-editor-slot";
      const fakeEditorInner = win.document.createElement("div");
      fakeEditorInner.id = "cm-live-instance";
      editorSlot.appendChild(fakeEditorInner as unknown as Node);
      hydrated.activeEditorSlot = editorSlot;

      let restoredCalls = 0;
      const render1 = renderQuartoChunk(md, rawQmd.replace("Original text.", "Edited text 1."), {
        manifest: makeManifest(),
        file,
        lineOffset: 1,
        lineEnd: 11,
        cellOccurrences: new Map(),
        liveCellIds: new Set([cellId]),
        activeEdit: { file, startLine: 3, endLine: 4, isEmpty: false },
        unsyncedCount: 0,
      });

      morphRegion(hydrated, file, regionId, render1.html, {
        onEditorSlotRestored: () => restoredCalls++,
      });
      // Initial mount swapped placeholder with our live slot
      expect(restoredCalls).toBe(1);
      expect(win.document.getElementById("cm-live-instance")).toBe(fakeEditorInner);
      expect(win.document.getElementById("live-plot")).toBe(liveSvg);

      // Subsequent keystrokes keep the EXACT editor slot node without replacing or blurring!
      const render2 = renderQuartoChunk(
        md,
        rawQmd.replace("Original text.", "Edited text 1.\n\nSplit into second paragraph!"),
        {
          manifest: makeManifest(),
          file,
          lineOffset: 1,
          lineEnd: 13,
          cellOccurrences: new Map(),
          liveCellIds: new Set([cellId]),
          activeEdit: { file, startLine: 3, endLine: 6, isEmpty: false },
          unsyncedCount: 0,
        },
      );

      morphRegion(hydrated, file, regionId, render2.html, {
        onEditorSlotRestored: () => restoredCalls++,
      });

      // Zero re-attachment on subsequent keystrokes!
      expect(restoredCalls).toBe(1);
      expect(win.document.getElementById("cm-live-instance")).toBe(fakeEditorInner);
      expect(win.document.getElementById("live-plot")).toBe(liveSvg);
      expect(host.querySelectorAll(`[${MARKERS.editingTargetAttr}="true"]`).length).toBe(2);
    } finally {
      for (const [k, v] of Object.entries(prevGlobals)) {
        (globalThis as Record<string, unknown>)[k] = v;
      }
    }
  });

  test("ProzenBlockEditor binds CM6 directly to a sticky Y.Text slice with live layout toggle and awareness", () => {
    const win = new Window();
    const domGlobals = [
      "window",
      "document",
      "Node",
      "Element",
      "HTMLElement",
      "Range",
      "Selection",
      "MutationObserver",
      "getComputedStyle",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ] as const;

    const prevGlobals: Record<string, unknown> = {};
    for (const key of domGlobals) {
      prevGlobals[key] = (globalThis as Record<string, unknown>)[key];
      (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
    }

    try {
      const doc = new Y.Doc();
      const awareness = new awarenessProtocol.Awareness(doc);
      const file = "sections/_summary.qmd";
      const yText = getOrCreateFileText(
        doc,
        file,
        "# Summary\n\nNine years (`{julia} data_numbers.weeks` weeks) of data.\n\nNext paragraph.",
      );

      const layouts: string[] = [];
      let closed = false;
      const editor = new ProzenBlockEditor({
        doc,
        awareness,
        file,
        yText,
        startLine: 3,
        endLine: 4,
        layout: "split",
        user: { name: "Alice", color: "#2563eb" },
        onRangeChange: () => {},
        onToggleLayout: (next) => {
          layouts.push(next);
          editor.setLayout(next);
        },
        onClose: () => {
          closed = true;
        },
      });

      (win.document.body as unknown as HTMLElement).appendChild(editor.rootEl);
      expect(editor.getRange()).toEqual({ startLine: 3, endLine: 4, isEmpty: false });
      expect(editor.rootEl.querySelector(".prozen-editor-meta")?.textContent).toBe(
        "sections/_summary.qmd · L3",
      );

      // Awareness publishes active editing block for Alice
      const localAwareness = awareness.getLocalState() as {
        user?: { name: string };
        editing?: { file: string; startLine: number };
      };
      expect(localAwareness.user?.name).toBe("Alice");
      expect(localAwareness.editing?.file).toBe(file);
      expect(localAwareness.editing?.startLine).toBe(3);

      // Remote insert above shifts tracked line range cleanly without corrupting the slice
      yText.insert(0, "Preface line.\n\n");
      expect(editor.getRange()).toEqual({ startLine: 5, endLine: 6, isEmpty: false });
      expect(editor.rootEl.querySelector(".prozen-editor-meta")?.textContent).toBe(
        "sections/_summary.qmd · L5",
      );

      // Per-user layout toggle switches from split -> source (hiding split preview bar)
      (editor.rootEl.querySelector('[data-layout="source"]') as HTMLButtonElement).click();
      expect(layouts).toEqual(["source"]);
      expect(
        (editor.rootEl.querySelector(".prozen-editor-split-bar") as HTMLElement).style.display,
      ).toBe("none");

      // Done button closes editor cleanly
      (editor.rootEl.querySelector(".prozen-editor-done-btn") as HTMLButtonElement).click();
      expect(closed).toBe(true);

      editor.destroy();
      const postState = awareness.getLocalState() as { editing?: unknown };
      expect(postState.editing).toBeNull();
      awareness.destroy();
      doc.destroy();
    } finally {
      for (const [k, v] of Object.entries(prevGlobals)) {
        (globalThis as Record<string, unknown>)[k] = v;
      }
    }
  });
});
