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
import { hydrateDocument, morphRegion, wrapActiveEditorSplit } from "../client/src/morph.ts";
import { annotatePass1Region } from "../client/src/pass1-annotate.ts";
import {
  createQuartoRenderer,
  extractEditableBlockMaps,
  renderQuartoChunk,
} from "../client/src/renderer.ts";

(globalThis as { __PROZEN_NO_AUTOBOOT__?: boolean }).__PROZEN_NO_AUTOBOOT__ = true;
const { ProzenClient } = await import("../client/src/index.ts");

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

      // Editor slot and target blocks are paired inside a stable split wrapper for H/V split CSS
      const splitWrapper = host.querySelector(`#${MARKERS.editorSplitId}`);
      expect(splitWrapper).not.toBeNull();
      expect(splitWrapper?.querySelector(`#${MARKERS.editorSlotId}`)).toBe(editorSlot as unknown as Element);
      expect(splitWrapper?.querySelectorAll(`.prozen-split-preview > [${MARKERS.editingTargetAttr}="true"]`).length).toBe(2);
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

      // Per-user layout toggle switches from split -> split-vertical -> source -> split
      (editor.rootEl.querySelector('[data-layout="split-vertical"]') as HTMLButtonElement).click();
      expect(layouts).toEqual(["split-vertical"]);
      expect(
        editor.rootEl.querySelector('[data-layout="split-vertical"]')?.classList.contains("active"),
      ).toBe(true);
      expect(
        editor.rootEl.querySelector('[data-layout="split"]')?.classList.contains("active"),
      ).toBe(false);
      expect(
        (editor.rootEl.querySelector(".prozen-editor-split-bar") as HTMLElement).style.display,
      ).toBe("none");

      (editor.rootEl.querySelector('[data-layout="source"]') as HTMLButtonElement).click();
      expect(layouts).toEqual(["split-vertical", "source"]);
      expect(
        (editor.rootEl.querySelector(".prozen-editor-split-bar") as HTMLElement).style.display,
      ).toBe("none");

      (editor.rootEl.querySelector('[data-layout="split"]') as HTMLButtonElement).click();
      expect(layouts).toEqual(["split-vertical", "source", "split"]);
      expect(
        (editor.rootEl.querySelector(".prozen-editor-split-bar") as HTMLElement).style.display,
      ).toBe("");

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

  test("wrapActiveEditorSplit pairs headings inside Pandoc sections and marks empty blocks", () => {
    const win = new Window();
    const doc = win.document as unknown as Document;

    // Heading starting a Pandoc <section>: slot moves inside <section> paired with target heading
    const headingHtml = `
      <div id="${MARKERS.editorSlotId}" class="prozen-editor-slot"></div>
      <section id="sec-methods" class="level2">
        <h2 ${MARKERS.editingTargetAttr}="true">Methods</h2>
        <p>Body paragraph stays outside the split wrapper.</p>
      </section>
    `;
    const wrappedHeading = wrapActiveEditorSplit(doc, headingHtml);
    const div1 = doc.createElement("div");
    div1.innerHTML = wrappedHeading;
    const sec = div1.querySelector("section#sec-methods");
    expect(sec).not.toBeNull();
    expect(sec?.firstElementChild?.id).toBe(MARKERS.editorSplitId);
    expect(sec?.querySelector(`#${MARKERS.editorSplitId} > #${MARKERS.editorSlotId}`)).not.toBeNull();
    expect(sec?.querySelector(`#${MARKERS.editorSplitId} > .prozen-split-preview > h2`)?.textContent).toBe("Methods");
    expect(sec?.lastElementChild?.tagName).toBe("P");

    // Empty block still creates split wrapper with empty indicator
    const emptyHtml = `<div id="${MARKERS.editorSlotId}" class="prozen-editor-slot"></div><p>Unrelated neighbor</p>`;
    const wrappedEmpty = wrapActiveEditorSplit(doc, emptyHtml);
    const div2 = doc.createElement("div");
    div2.innerHTML = wrappedEmpty;
    const emptyWrapper = div2.querySelector(`#${MARKERS.editorSplitId}`);
    expect(emptyWrapper?.getAttribute("data-prozen-split-empty")).toBe("true");
    expect(emptyWrapper?.querySelector(".prozen-split-preview")?.children.length).toBe(0);
    expect(div2.lastElementChild?.tagName).toBe("P");
  });

  test("ProzenClient settings popover switches and persists horizontal/vertical/source layouts", () => {
    const win = new Window({ url: "http://127.0.0.1:4343/" });
    const domGlobals = [
      "window",
      "document",
      "Document",
      "DocumentFragment",
      "DOMParser",
      "Comment",
      "HTMLElement",
      "HTMLInputElement",
      "HTMLTextAreaElement",
      "HTMLTemplateElement",
      "HTMLHeadElement",
      "HTMLStyleElement",
      "HTMLOptionElement",
      "HTMLSelectElement",
      "Text",
      "Element",
      "Node",
      "NodeFilter",
      "localStorage",
      "sessionStorage",
      "location",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ] as const;

    const prevGlobals: Record<string, unknown> = {};
    for (const key of domGlobals) {
      prevGlobals[key] = (globalThis as Record<string, unknown>)[key];
      (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
    }

    try {
      win.document.write("<!doctype html><html><head></head><body><main><p>Doc</p></main></body></html>");
      win.document.close();

      new ProzenClient({ autoConnect: false });

      const doc = win.document as unknown as Document;
      const configBtn = doc.querySelector<HTMLButtonElement>(".prozen-config-btn")!;
      const popover = doc.querySelector<HTMLDivElement>(".prozen-config-popover")!;
      const horizBtn = popover.querySelector<HTMLButtonElement>('[data-layout="split"]')!;
      const vertBtn = popover.querySelector<HTMLButtonElement>('[data-layout="split-vertical"]')!;
      const srcBtn = popover.querySelector<HTMLButtonElement>('[data-layout="source"]')!;

      // Default is horizontal split
      expect(win.document.documentElement.getAttribute("data-prozen-edit-layout")).toBe("split");
      expect(horizBtn.classList.contains("active")).toBe(true);
      expect(configBtn.textContent).toBe("Edit: H-Split ⚙");

      // Switch to vertical split
      vertBtn.click();
      expect(win.document.documentElement.getAttribute("data-prozen-edit-layout")).toBe("split-vertical");
      expect(vertBtn.classList.contains("active")).toBe(true);
      expect(horizBtn.classList.contains("active")).toBe(false);
      expect(configBtn.textContent).toBe("Edit: V-Split ⚙");

      const saved = JSON.parse(win.localStorage.getItem("prozen:prefs:v1") || "{}") as {
        editLayout?: string;
      };
      expect(saved.editLayout).toBe("split-vertical");

      // Switch to MD only
      srcBtn.click();
      expect(win.document.documentElement.getAttribute("data-prozen-edit-layout")).toBe("source");
      expect(configBtn.textContent).toBe("Edit: MD ⚙");

      // Switch back to horizontal split
      horizBtn.click();
      expect(win.document.documentElement.getAttribute("data-prozen-edit-layout")).toBe("split");
      expect(configBtn.textContent).toBe("Edit: H-Split ⚙");
    } finally {
      win.close();
      for (const [k, v] of Object.entries(prevGlobals)) {
        (globalThis as Record<string, unknown>)[k] = v;
      }
    }
  });

  test("ProzenClient.bootLocalSandbox renders offline without network and preserves frozen cell DOM nodes", () => {
    const win = new Window({ url: "http://localhost:4321/demo-frame/" });
    const domGlobals = [
      "window",
      "document",
      "Document",
      "DocumentFragment",
      "DOMParser",
      "Comment",
      "HTMLElement",
      "HTMLInputElement",
      "HTMLTextAreaElement",
      "HTMLTemplateElement",
      "HTMLHeadElement",
      "HTMLStyleElement",
      "HTMLOptionElement",
      "HTMLSelectElement",
      "Text",
      "Element",
      "Node",
      "NodeFilter",
      "localStorage",
      "sessionStorage",
      "location",
      "requestAnimationFrame",
      "cancelAnimationFrame",
    ] as const;

    const prevGlobals: Record<string, unknown> = {};
    for (const key of domGlobals) {
      prevGlobals[key] = (globalThis as Record<string, unknown>)[key];
      (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
    }

    try {
      const file = "demo.qmd";
      const regionId = makeRegionId(file, 0);
      const cellHash = computeCellHash("{r}", "plot(x, y)");
      const cellId = makeCellId(cellHash, 0);
      const qmd = ["# Demo", "", "Original prose.", "", "```{r}", "plot(x, y)", "```"].join("\n");

      win.document.write(
        `<!doctype html><html><head></head><body><main>` +
          `<!-- ${MARKERS.regionStartPrefix} file="${file}" region="${regionId}" -->` +
          `<p>Initial</p>` +
          `<!-- ${MARKERS.cellStartPrefix} id="${cellId}" -->` +
          `<div class="cell"><div id="live-widget" data-state="untouched">widget</div></div>` +
          `<!-- ${MARKERS.cellEndPrefix} id="${cellId}" -->` +
          `<!-- ${MARKERS.regionEndPrefix} file="${file}" region="${regionId}" -->` +
          `</main></body></html>`,
      );
      win.document.close();

      const widgetBefore = win.document.getElementById("live-widget")!;
      const manifest: PreviewManifest = {
        ...makeManifest(),
        rootFile: file,
        watchedFiles: [file],
        cells: {
          [cellId]: {
            id: cellId,
            file,
            lang: "{r}",
            hash: cellHash,
            occurrence: 0,
          },
        },
      };

      const client = new ProzenClient({ autoConnect: false });
      client.bootLocalSandbox({ manifest, files: { [file]: qmd }, statusLabel: "Live Sandbox" });

      const doc = win.document as unknown as Document;
      expect(doc.querySelector(".prozen-status-text")?.textContent).toBe("Live Sandbox");
      expect(doc.querySelector<HTMLButtonElement>(".prozen-resync-btn")?.style.display).toBe("none");
      expect(doc.querySelector<HTMLButtonElement>(".prozen-render-btn")?.style.display).toBe("none");
      expect(doc.querySelector<HTMLButtonElement>(".prozen-comments-btn")?.style.display).not.toBe("none");
      expect(doc.body.textContent).toContain("Original prose.");

      // Frozen cell DOM node is identical object reference (never detached or reset)
      expect(win.document.getElementById("live-widget")).toBe(widgetBefore);

      // Resetting restores original text while keeping frozen widget untouched
      client.resetLocalSandbox({ [file]: qmd.replace("Original prose.", "Reset prose.") });
      expect(doc.body.textContent).toContain("Reset prose.");
      expect(win.document.getElementById("live-widget")).toBe(widgetBefore);

      // Two sandbox clients syncing over BroadcastChannel should NOT duplicate initial document text
      const peers = new Set<(ev: { data: unknown }) => void>();
      let sentFrames = 0;
      class MockBroadcastChannel {
        private handlers = new Set<(ev: { data: unknown }) => void>();
        constructor(_name: string) {}
        addEventListener(_type: string, fn: (ev: { data: unknown }) => void) {
          this.handlers.add(fn);
          peers.add(fn);
        }
        postMessage(data: unknown) {
          sentFrames++;
          for (const fn of peers) {
            if (!this.handlers.has(fn)) {
              fn({ data });
            }
          }
        }
        close() {
          for (const fn of this.handlers) peers.delete(fn);
        }
      }
      const prevBC = (globalThis as Record<string, unknown>).BroadcastChannel;
      (globalThis as Record<string, unknown>).BroadcastChannel = MockBroadcastChannel;
      try {
        const alice = new ProzenClient({ autoConnect: false });
        alice.bootLocalSandbox({
          manifest,
          files: { [file]: qmd },
          userName: "Alice",
          userColor: "#2563eb",
          broadcastChannel: "test-demo",
        });
        const bob = new ProzenClient({ autoConnect: false });
        bob.bootLocalSandbox({
          manifest,
          files: { [file]: qmd },
          userName: "Bob",
          userColor: "#059669",
          broadcastChannel: "test-demo",
        });
        // Bounded message exchange (no SyncStep1 ping-pong)
        expect(sentFrames).toBeLessThan(15);
        // Neither doc duplicated the initial content
        const aliceDocText = (alice as unknown as { ydoc: Y.Doc }).ydoc
          .getMap<Y.Text>("files")
          .get(file)!
          .toString();
        const bobDocText = (bob as unknown as { ydoc: Y.Doc }).ydoc
          .getMap<Y.Text>("files")
          .get(file)!
          .toString();
        expect(aliceDocText).toBe(qmd);
        expect(bobDocText).toBe(qmd);
        // Both peers see each other in Awareness
        expect(
          (alice as unknown as { awareness: awarenessProtocol.Awareness }).awareness.getStates()
            .size,
        ).toBe(2);
        expect(
          (bob as unknown as { awareness: awarenessProtocol.Awareness }).awareness.getStates().size,
        ).toBe(2);

        // Now test per-branch isolation, working-copy persistence, and cross-branch presence
        peers.clear();
        const altQmd = qmd.replace("Original prose.", "Alt branch prose.");
        const historySeed = {
          rootFile: file,
          initialBranchId: "main",
          branches: [
            {
              id: "main",
              name: "main",
              baseRevisionId: "rev_1",
              headRevisionId: "rev_1",
              pass1VersionId: "p1",
              createdBy: "Alice",
              createdAt: "2026-04-01T00:00:00Z",
              status: "active" as const,
            },
            {
              id: "alt-intro",
              name: "alt-intro",
              baseRevisionId: "rev_1",
              headRevisionId: "rev_2",
              pass1VersionId: "p1",
              createdBy: "Bob",
              createdAt: "2026-04-01T00:01:00Z",
              status: "active" as const,
            },
          ],
          revisions: [
            {
              id: "rev_1",
              parentId: null,
              branchId: "main",
              kind: "publish" as const,
              message: "Initial",
              authors: ["Alice"],
              createdAt: "2026-04-01T00:00:00Z",
              files: { [file]: qmd },
            },
            {
              id: "rev_2",
              parentId: "rev_1",
              branchId: "alt-intro",
              kind: "named" as const,
              message: "Alt intro",
              authors: ["Bob"],
              createdAt: "2026-04-01T00:01:00Z",
              files: { [file]: altQmd },
            },
          ],
        };

        const alice2 = new ProzenClient({ autoConnect: false });
        alice2.bootLocalSandbox({
          manifest,
          files: { [file]: qmd },
          userName: "Alice",
          userColor: "#2563eb",
          broadcastChannel: "test-branches",
          history: historySeed,
        });
        const bob2 = new ProzenClient({ autoConnect: false });
        bob2.bootLocalSandbox({
          manifest,
          files: { [file]: qmd },
          userName: "Bob",
          userColor: "#059669",
          broadcastChannel: "test-branches",
          history: historySeed,
        });

        type SandboxInternal = {
          ydoc: Y.Doc;
          switchBranch: (id: string) => void;
          getSandboxActivePeers: () => Array<{ name: string; branchId: string }>;
        };
        const a2 = alice2 as unknown as SandboxInternal;
        const b2 = bob2 as unknown as SandboxInternal;

        // 1. Alice edits main, then switches to alt-intro
        const mainTextA = a2.ydoc.getMap<Y.Text>("files").get(file)!;
        mainTextA.insert(mainTextA.length, "\nUnsaved main edit.");
        expect(b2.ydoc.getMap<Y.Text>("files").get(file)!.toString()).toContain("Unsaved main edit.");

        a2.switchBranch("alt-intro");

        // Cross-branch presence reports Alice on alt-intro and Bob on main!
        const bobSeenPeers = b2.getSandboxActivePeers();
        expect(bobSeenPeers.find((p) => p.name === "Alice")?.branchId).toBe("alt-intro");
        expect(bobSeenPeers.find((p) => p.name === "Bob")?.branchId).toBe("main");

        // 2. Alice edits alt-intro -> MUST NOT leak into Bob's main branch
        const altTextA = a2.ydoc.getMap<Y.Text>("files").get(file)!;
        altTextA.insert(altTextA.length, "\nOnly on alt-intro.");
        expect(b2.ydoc.getMap<Y.Text>("files").get(file)!.toString()).not.toContain("Only on alt-intro.");

        // 3. Alice switches back to main -> her unsaved main edit is preserved!
        a2.switchBranch("main");
        expect(a2.ydoc.getMap<Y.Text>("files").get(file)!.toString()).toContain("Unsaved main edit.");
        expect(a2.ydoc.getMap<Y.Text>("files").get(file)!.toString()).not.toContain("Only on alt-intro.");

        // 4. Alice is back on main while Bob switches to alt-intro -> Alice's background branch
        //    state replies to Bob's SyncStep1 so Bob immediately sees Alice's earlier alt-intro edit!
        b2.switchBranch("alt-intro");
        expect(b2.ydoc.getMap<Y.Text>("files").get(file)!.toString()).toContain("Only on alt-intro.");
        // And Bob's main edits did not get overwritten when Alice stayed on main
        expect(a2.ydoc.getMap<Y.Text>("files").get(file)!.toString()).toContain("Unsaved main edit.");

        // 5. Alice switches back to alt-intro -> her unsaved alt-intro edit is still preserved
        a2.switchBranch("alt-intro");
        expect(a2.ydoc.getMap<Y.Text>("files").get(file)!.toString()).toContain("Only on alt-intro.");
      } finally {
        (globalThis as Record<string, unknown>).BroadcastChannel = prevBC;
      }
    } finally {
      win.close();
      for (const [k, v] of Object.entries(prevGlobals)) {
        (globalThis as Record<string, unknown>)[k] = v;
      }
    }
  });
});
