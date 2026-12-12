import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  type PreviewManifest,
  MANIFEST_VERSION,
  MARKERS,
  Y,
  awarenessProtocol,
  computeInlineHash,
  getOrCreateFileText,
  makeInlineId,
  makeRegionId,
} from "@prozen/shared";
import { ProzenBlockEditor } from "../client/src/editor.ts";
import { hydrateDocument, morphRegion } from "../client/src/morph.ts";
import {
  PreviewCursorController,
  parseMarkdownCursorStream,
  parseMarkdownReverseStream,
  resolveMarkdownOffsetInBlock,
  resolveMarkdownSelectionFromPreview,
} from "../client/src/preview-cursor.ts";
import { createQuartoRenderer, renderQuartoChunk } from "../client/src/renderer.ts";

(globalThis as { __PROZEN_NO_AUTOBOOT__?: boolean }).__PROZEN_NO_AUTOBOOT__ = true;
const { ProzenClient } = await import("../client/src/index.ts");

function makeManifest(extra?: Partial<PreviewManifest>): PreviewManifest {
  return {
    version: MANIFEST_VERSION,
    rootFile: "paper.qmd",
    projectDir: "/tmp",
    docDir: "/tmp",
    renderedAt: "2026-12-11T00:00:00Z",
    watchedFiles: ["paper.qmd"],
    regions: {},
    cells: {},
    inlines: {},
    xrefs: {},
    citations: {},
    ...extra,
  };
}

/**
 * Helper to serialize an element's text with `|` inserted where `.prozen-preview-cursor` sits,
 * making exact caret placement assertions super clear and readable.
 */
function serializeWithCaret(el: Node): string {
  if (el.nodeType === 3) {
    return (el as Text).data;
  }
  if (el.nodeType !== 1) return "";
  const elem = el as Element;
  if (elem.classList.contains("prozen-preview-cursor")) {
    return "|";
  }
  if (elem.classList.contains("header-section-number")) {
    return "";
  }
  if (elem.classList.contains("katex")) {
    return "[MATH]";
  }
  let out = "";
  for (let i = 0; i < elem.childNodes.length; i++) {
    out += serializeWithCaret(elem.childNodes[i]!);
  }
  return out;
}

describe("Synced preview cursor (Markdown pane -> rendered preview)", () => {
  test("parseMarkdownCursorStream maps bold, italic, links, intraword underscores, and headings", () => {
    // Cursor inside bold word
    const boldMd = "Hello **bold** world";
    const boldStream = parseMarkdownCursorStream(boldMd, boldMd.indexOf("ld**"));
    expect(boldStream.textChunks).toEqual(["Hello bold world"]);
    expect(boldStream.cursor).toEqual({ kind: "text", chunkIdx: 0, offset: "Hello bo".length });

    // Cursor inside link label vs inside link URL
    const linkMd = "Visit [Quarto](https://quarto.org) now";
    const inLabel = parseMarkdownCursorStream(linkMd, linkMd.indexOf("rto]"));
    expect(inLabel.textChunks).toEqual(["Visit Quarto now"]);
    expect(inLabel.cursor).toEqual({ kind: "text", chunkIdx: 0, offset: "Visit Qua".length });

    const inUrl = parseMarkdownCursorStream(linkMd, linkMd.indexOf("quarto.org"));
    expect(inUrl.cursor).toEqual({ kind: "text", chunkIdx: 0, offset: "Visit Quarto".length });

    // Intraword underscores stay intact
    const snakeMd = "Check `foo_bar` and my_var_name today";
    const snakeStream = parseMarkdownCursorStream(snakeMd, snakeMd.indexOf("var_name"));
    expect(snakeStream.textChunks).toEqual(["Check foo_bar and my_var_name today"]);
    expect(snakeStream.cursor).toEqual({
      kind: "text",
      chunkIdx: 0,
      offset: "Check foo_bar and my_".length,
    });

    // Heading prefix & Pandoc attribute block are stripped
    const headingMd = "## Methods & Data {#sec-methods}";
    const hStream = parseMarkdownCursorStream(headingMd, headingMd.indexOf("Data"));
    expect(hStream.textChunks).toEqual(["Methods & Data"]);
    expect(hStream.cursor).toEqual({ kind: "text", chunkIdx: 0, offset: "Methods & ".length });
  });

  test("PreviewCursorController syncs caret across formatting, atoms (inline exec, math, citations), headings, lists, and tables", () => {
    const win = new Window();
    const doc = win.document as unknown as Document;
    const controller = new PreviewCursorController();

    const weeksId = makeInlineId(computeInlineHash("julia", "data_numbers.weeks"));
    const md = createQuartoRenderer();
    const manifest = makeManifest({
      inlines: {
        [weeksId]: { hash: weeksId, html: "468", source: "data_numbers.weeks" },
      },
      citations: {
        smith2020: {
          key: "smith2020",
          inline: "Smith (2020)",
          paren: "(Smith 2020)",
          href: "#ref-smith2020",
          hoverHtml: "Smith 2020",
        },
      },
      xrefs: {
        "fig-1": { id: "fig-1", type: "fig", label: "Figure 1", number: "1", href: "#fig-1" },
      },
    });

    const renderPreview = (source: string): HTMLElement => {
      const rendered = renderQuartoChunk(md, source, {
        manifest,
        file: "paper.qmd",
        lineOffset: 1,
        lineEnd: source.split("\n").length,
        cellOccurrences: new Map(),
        liveCellIds: new Set(),
        activeEdit: {
          file: "paper.qmd",
          startLine: 1,
          endLine: source.split("\n").length + 1,
          isEmpty: false,
        },
        unsyncedCount: 0,
      });
      const previewRoot = doc.createElement("div");
      previewRoot.className = "prozen-split-preview";
      previewRoot.innerHTML = rendered.html;
      previewRoot.querySelector(`#${MARKERS.editorSlotId}`)?.remove();
      return previewRoot;
    };

    // 1. Formatted prose with inline exec, citation, xref, and math
    const richMd =
      "Nine years (`{julia} data_numbers.weeks` weeks) of **clean** data [@smith2020], see @fig-1 and $x+1$!";
    const richPreview = renderPreview(richMd);

    // Cursor inside **clean** (between 'cl' and 'ean')
    controller.sync(richPreview, {
      file: "paper.qmd",
      sliceText: richMd,
      startLine: 1,
      endLine: 2,
      isEmpty: false,
      anchor: richMd.indexOf("ean**"),
      head: richMd.indexOf("ean**"),
    });
    const strongEl = richPreview.querySelector("strong")!;
    expect(serializeWithCaret(strongEl)).toBe("cl|ean");

    // Cursor after the rendered citation and xref, right before "!"
    controller.sync(richPreview, {
      file: "paper.qmd",
      sliceText: richMd,
      startLine: 1,
      endLine: 2,
      isEmpty: false,
      anchor: richMd.indexOf("!"),
      head: richMd.indexOf("!"),
    });
    const richP = richPreview.querySelector("p")!;
    expect(serializeWithCaret(richP).endsWith("[MATH]|!")).toBe(true);

    // Cursor inside first half of math snaps before .math/.katex; second half snaps after
    const mathStart = richMd.indexOf("$x+1$");
    controller.sync(richPreview, {
      file: "paper.qmd",
      sliceText: richMd,
      startLine: 1,
      endLine: 2,
      isEmpty: false,
      anchor: mathStart + 1,
      head: mathStart + 1,
    });
    expect(serializeWithCaret(richP)).toContain("and |[MATH]!");

    controller.sync(richPreview, {
      file: "paper.qmd",
      sliceText: richMd,
      startLine: 1,
      endLine: 2,
      isEmpty: false,
      anchor: mathStart + 4,
      head: mathStart + 4,
    });
    expect(serializeWithCaret(richP)).toContain("and [MATH]|!");

    // 2. Heading with Quarto header-section-number skipped
    const headingMd = "## Introduction {#sec-intro}";
    const headingPreview = renderPreview(headingMd);
    const h2 = headingPreview.querySelector("h2")!;
    const secNum = doc.createElement("span");
    secNum.className = "header-section-number";
    secNum.textContent = "1.2";
    h2.prepend(secNum, doc.createTextNode(" "));

    controller.sync(headingPreview, {
      file: "paper.qmd",
      sliceText: headingMd,
      startLine: 1,
      endLine: 2,
      isEmpty: false,
      anchor: headingMd.indexOf("duction"),
      head: headingMd.indexOf("duction"),
    });
    expect(serializeWithCaret(h2).trim()).toBe("Intro|duction");

    // 3. Multi-paragraph block inside one active editor
    const multiMd = "First paragraph.\n\nSecond paragraph.";
    const multiPreview = renderPreview(multiMd);
    controller.sync(multiPreview, {
      file: "paper.qmd",
      sliceText: multiMd,
      startLine: 1,
      endLine: 4,
      isEmpty: false,
      anchor: multiMd.indexOf("ond paragraph"),
      head: multiMd.indexOf("ond paragraph"),
    });
    const paras = multiPreview.querySelectorAll("p");
    expect(paras.length).toBe(2);
    expect(serializeWithCaret(paras[0]!)).toBe("First paragraph.");
    expect(serializeWithCaret(paras[1]!)).toBe("Sec|ond paragraph.");

    // 4. List items: caret lands inside <li>, never directly inside <ul>
    const listMd = "- First item\n- Second item";
    const listPreview = renderPreview(listMd);
    controller.sync(listPreview, {
      file: "paper.qmd",
      sliceText: listMd,
      startLine: 1,
      endLine: 3,
      isEmpty: false,
      anchor: listMd.indexOf("cond item"),
      head: listMd.indexOf("cond item"),
    });
    const items = listPreview.querySelectorAll("li");
    expect(serializeWithCaret(items[1]!)).toBe("Se|cond item");
    expect(controller.element?.parentElement?.tagName).toBe("LI");

    // 5. Table cells: caret lands inside <td>, never directly inside <table>/<tr>
    const tableMd = "| Name | Score |\n| --- | --- |\n| Alice | 95 |";
    const tablePreview = renderPreview(tableMd);
    controller.sync(tablePreview, {
      file: "paper.qmd",
      sliceText: tableMd,
      startLine: 1,
      endLine: 4,
      isEmpty: false,
      anchor: tableMd.indexOf("ice |"),
      head: tableMd.indexOf("ice |"),
    });
    const aliceCell = tablePreview.querySelector("tbody td")!;
    expect(serializeWithCaret(aliceCell)).toBe("Al|ice");
    expect(controller.element?.parentElement?.tagName).toBe("TD");

    // 6. Fenced code block: exact offset inside <code>
    const codeMd = "```python\nprint('hello')\n```";
    const codePreview = renderPreview(codeMd);
    controller.sync(codePreview, {
      file: "paper.qmd",
      sliceText: codeMd,
      startLine: 1,
      endLine: 4,
      isEmpty: false,
      anchor: codeMd.indexOf("hello"),
      head: codeMd.indexOf("hello"),
    });
    expect(serializeWithCaret(codePreview.querySelector("code")!)).toBe("print('|hello')\n");

    // 7. Empty block places caret inside previewRoot without crashing
    const emptyPreview = doc.createElement("div");
    emptyPreview.className = "prozen-split-preview";
    expect(
      controller.sync(emptyPreview, {
        file: "paper.qmd",
        sliceText: "",
        startLine: 1,
        endLine: 1,
        isEmpty: true,
        anchor: 0,
        head: 0,
      }),
    ).toBe(true);
    expect(emptyPreview.querySelector(".prozen-preview-cursor")).not.toBeNull();

    // Clearing removes caret cleanly and normalizes split text nodes
    controller.clear();
    expect(emptyPreview.querySelector(".prozen-preview-cursor")).toBeNull();
  });

  test("ProzenBlockEditor cursor movements stay synced with live morphed preview and clean up before morph", () => {
    const win = new Window();
    const domGlobals = [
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
      const file = "paper.qmd";
      const regionId = makeRegionId(file, 0);
      win.document.body.innerHTML = `
        <main>
          <!-- prozen:region-start file="${file}" region="${regionId}" -->
          <p>Hello **world** today.</p>
          <!-- prozen:region-end file="${file}" region="${regionId}" -->
        </main>
      `;

      const domDoc = win.document as unknown as Document;
      const hydrated = hydrateDocument(domDoc);
      const md = createQuartoRenderer();
      const doc = new Y.Doc();
      const awareness = new awarenessProtocol.Awareness(doc);
      const yText = getOrCreateFileText(doc, file, "Hello **world** today.");
      const cursorCtrl = new PreviewCursorController();

      const syncPreviewDom = (editor: ProzenBlockEditor) => {
        cursorCtrl.clear();
        const range = editor.getRange();
        const rendered = renderQuartoChunk(md, yText.toString(), {
          manifest: makeManifest(),
          file,
          lineOffset: 1,
          lineEnd: 1,
          cellOccurrences: new Map(),
          liveCellIds: new Set(),
          activeEdit: {
            file,
            startLine: range.startLine,
            endLine: range.endLine,
            isEmpty: range.isEmpty,
          },
          unsyncedCount: 0,
        });
        morphRegion(hydrated, file, regionId, rendered.html);
        const previewRoot = domDoc.querySelector<HTMLElement>(
          `#${MARKERS.editorSplitId} .prozen-split-preview`,
        );
        cursorCtrl.sync(previewRoot, editor.getCursorSnapshot(), { color: "#7c3aed" });
      };

      const editor = new ProzenBlockEditor({
        doc,
        awareness,
        file,
        yText,
        startLine: 1,
        endLine: 2,
        layout: "split-vertical",
        user: { name: "Bob", color: "#7c3aed" },
        onRangeChange: () => {},
        onCursorChange: (snap) => {
          const previewRoot = domDoc.querySelector<HTMLElement>(
            `#${MARKERS.editorSplitId} .prozen-split-preview`,
          );
          cursorCtrl.sync(previewRoot, snap, { color: "#7c3aed" });
        },
        onToggleLayout: () => {},
        onClose: () => {},
      });

      hydrated.activeEditorSlot = editor.rootEl;
      syncPreviewDom(editor);

      // Initially cursor starts at the end of the slice
      const previewEl = domDoc.querySelector(
        `#${MARKERS.editorSplitId} .prozen-split-preview`,
      )!;
      expect(serializeWithCaret(previewEl)).toBe("Hello world today.|");

      // Move CM6 cursor inside **world** -> preview cursor follows immediately without re-morphing
      editor.setSelection(11); // "Hello **wor|ld** today."
      expect(serializeWithCaret(previewEl)).toBe("Hello wor|ld today.");
      expect(
        cursorCtrl.element?.style.getPropertyValue("--prozen-preview-cursor-color"),
      ).toBe("#7c3aed");

      // Move CM6 cursor to the very start
      editor.setSelection(0);
      expect(serializeWithCaret(previewEl)).toBe("|Hello world today.");

      // Remote/CRDT insert before the word updates the morphed preview and keeps caret synced
      editor.setSelection(11); // "Hello **wor|ld** today."
      yText.insert(0, "Prefix: ");
      syncPreviewDom(editor);
      expect(serializeWithCaret(previewEl)).toBe("Prefix: Hello wor|ld today.");

      // Clear & destroy cleanly
      cursorCtrl.clear();
      expect(previewEl.querySelector(".prozen-preview-cursor")).toBeNull();
      editor.destroy();
      awareness.destroy();
      doc.destroy();
    } finally {
      for (const [k, v] of Object.entries(prevGlobals)) {
        (globalThis as Record<string, unknown>)[k] = v;
      }
    }
  });
});

describe("Reactive preview cursor & selection (rendered preview -> Markdown editor)", () => {
  test("parseMarkdownReverseStream treats opaque atoms and formatted text as protected atoms with exact source bounds", () => {
    const md =
      "See $x^2 + 1$ and `{r} mean(x)` plus **bold** and *italic* and `code` and ~~old~~ and [link](https://quarto.org) with foo_bar.";
    const stream = parseMarkdownReverseStream(md, { allowBareR: true });

    expect(stream.atoms.map((a) => [a.kind, md.slice(a.srcStart, a.srcEnd)])).toEqual([
      ["math", "$x^2 + 1$"],
      ["inline-code", "`{r} mean(x)`"],
      ["formatted", "**bold**"],
      ["formatted", "*italic*"],
      ["formatted", "`code`"],
      ["formatted", "~~old~~"],
      ["formatted", "[link](https://quarto.org)"],
    ]);

    // Intraword underscore `foo_bar` stays plain text with exact character offsets
    const lastChunk = stream.textChunks[stream.textChunks.length - 1]!;
    expect(lastChunk).toBe(" with foo_bar.");
    const lastOffsets = stream.charOffsets[stream.charOffsets.length - 1]!;
    const fooIdx = lastChunk.indexOf("foo_bar");
    expect(md.slice(lastOffsets[fooIdx]!.start, lastOffsets[fooIdx + 6]!.end)).toBe("foo_bar");

    // Adjacent & nested emphasis spans split accurately
    const adj = "**a***b* and **outer *inner* end**";
    const adjStream = parseMarkdownReverseStream(adj);
    expect(adjStream.atoms.map((a) => adj.slice(a.srcStart, a.srcEnd))).toEqual([
      "**a**",
      "*b*",
      "**outer *inner* end**",
    ]);
  });

  test("clicks and drags in rendered preview resolve plain text accurately and snap protected atoms/formatting to their start", () => {
    const win = new Window();
    const domDoc = win.document as unknown as Document;
    const md = createQuartoRenderer();
    const file = "paper.qmd";
    const inlineCode = "`{r} mean(x)`";
    const inlineId = makeInlineId(computeInlineHash("r", "mean(x)"));
    const manifest = makeManifest({
      knitrInlineR: true,
      inlines: {
        [inlineId]: { hash: inlineId, html: "<span>4.2</span>", source: "mean(x)" },
      },
      citations: {
        smith2020: {
          key: "smith2020",
          inline: "Smith (2020)",
          paren: "Smith 2020",
          href: "#ref-smith2020",
          hoverHtml: "Smith 2020",
        },
      },
      xrefs: {
        "fig-fit": { id: "fig-fit", type: "fig", label: "Figure 1", number: "1", href: "#fig-fit" },
      },
    });

    const renderPreviewBlock = (sliceText: string) => {
      const lineCount = sliceText.split("\n").length;
      const rendered = renderQuartoChunk(md, sliceText, {
        manifest,
        file,
        lineOffset: 1,
        lineEnd: lineCount,
        cellOccurrences: new Map(),
        liveCellIds: new Set(),
        activeEdit: { file, startLine: 1, endLine: lineCount + 1, isEmpty: false },
        unsyncedCount: 0,
      });
      const root = domDoc.createElement("div");
      root.className = "prozen-split-preview";
      root.innerHTML = rendered.html;
      return {
        root,
        snapshot: {
          file,
          sliceText,
          startLine: 1,
          endLine: lineCount + 1,
          isEmpty: false,
          anchor: sliceText.length,
          head: sliceText.length,
        },
      };
    };

    // 1. Mixed plain text + inline math + inline executable code + bold + citation + xref
    const mixedMd = `Value $x = 2$ with ${inlineCode} and **bold text** plus [@smith2020] in @fig-fit end.`;
    const { root, snapshot } = renderPreviewBlock(mixedMd);
    const p = root.querySelector("p")!;

    // Plain text click before "end."
    const lastText = p.lastChild as Text;
    const endIdxInNode = lastText.data.indexOf("end.");
    const plainClick = resolveMarkdownSelectionFromPreview(
      root,
      snapshot,
      { anchor: { node: lastText, offset: endIdxInNode } },
      { allowBareR: true, knownCitations: manifest.citations },
    );
    expect(plainClick).toEqual({
      anchor: mixedMd.indexOf("end."),
      head: mixedMd.indexOf("end."),
      protectedHit: false,
    });

    // Click inside inline LaTeX math -> snaps to start of `$x = 2$`
    const mathEl = p.querySelector(".math")!;
    const mathClick = resolveMarkdownSelectionFromPreview(
      root,
      snapshot,
      { anchor: { node: mathEl.firstChild!, offset: 0 }, fallbackTarget: mathEl },
      { allowBareR: true, knownCitations: manifest.citations },
    );
    expect(mathClick).toEqual({
      anchor: mixedMd.indexOf("$x = 2$"),
      head: mixedMd.indexOf("$x = 2$"),
      protectedHit: true,
    });

    // Click inside inline computation `{r} mean(x)` -> snaps to start of `` `{r} mean(x)` ``
    const inlineEl = p.querySelector(`.${MARKERS.inlineClass}`)!;
    const inlineClick = resolveMarkdownSelectionFromPreview(
      root,
      snapshot,
      { anchor: { node: inlineEl.firstChild!, offset: 0 }, fallbackTarget: inlineEl },
      { allowBareR: true, knownCitations: manifest.citations },
    );
    expect(inlineClick).toEqual({
      anchor: mixedMd.indexOf(inlineCode),
      head: mixedMd.indexOf(inlineCode),
      protectedHit: true,
    });

    // Click inside **bold text** -> treated like an opaque atom, snaps to start of `**bold text**`
    const strongEl = p.querySelector("strong")!;
    const strongText = strongEl.firstChild as Text;
    const strongClick = resolveMarkdownSelectionFromPreview(
      root,
      snapshot,
      { anchor: { node: strongText, offset: 4 }, fallbackTarget: strongEl },
      { allowBareR: true, knownCitations: manifest.citations },
    );
    expect(strongClick).toEqual({
      anchor: mixedMd.indexOf("**bold text**"),
      head: mixedMd.indexOf("**bold text**"),
      protectedHit: true,
    });

    // Drag-selecting purely inside plain text `"end"` selects that exact Markdown range
    const plainDrag = resolveMarkdownSelectionFromPreview(
      root,
      snapshot,
      {
        anchor: { node: lastText, offset: endIdxInNode },
        focus: { node: lastText, offset: endIdxInNode + 3 },
      },
      { allowBareR: true, knownCitations: manifest.citations },
    );
    expect(plainDrag).toEqual({
      anchor: mixedMd.indexOf("end"),
      head: mixedMd.indexOf("end") + 3,
      protectedHit: false,
    });

    // Drag-selecting INSIDE **bold text** refuses to select inside and collapses to start of **bold text**
    const dragInsideBold = resolveMarkdownSelectionFromPreview(
      root,
      snapshot,
      {
        anchor: { node: strongText, offset: 1 },
        focus: { node: strongText, offset: 6 },
      },
      { allowBareR: true, knownCitations: manifest.citations },
    );
    expect(dragInsideBold).toEqual({
      anchor: mixedMd.indexOf("**bold text**"),
      head: mixedMd.indexOf("**bold text**"),
      protectedHit: true,
    });

    // Drag-selecting ACROSS `$x = 2$` collapses safely to start of `$x = 2$`
    const firstText = p.firstChild as Text;
    const afterMathText = mathEl.nextSibling as Text;
    const dragAcrossMath = resolveMarkdownSelectionFromPreview(
      root,
      snapshot,
      {
        anchor: { node: firstText, offset: 0 },
        focus: { node: afterMathText, offset: 4 },
      },
      { allowBareR: true, knownCitations: manifest.citations },
    );
    expect(dragAcrossMath).toEqual({
      anchor: mixedMd.indexOf("$x = 2$"),
      head: mixedMd.indexOf("$x = 2$"),
      protectedHit: true,
    });

    // 2. Display math block always snaps to offset 0 (beginning of the block)
    const displayMathMd = "$$\nE = mc^2\n$$";
    const disp = renderPreviewBlock(displayMathMd);
    const dispTarget = disp.root.querySelector(`[${MARKERS.editingTargetAttr}="true"]`)!;
    const dispClick = resolveMarkdownOffsetInBlock(dispTarget, displayMathMd, null, null, {
      fallbackTarget: dispTarget,
    });
    expect(dispClick).toEqual({ anchor: 0, head: 0, protectedHit: true });

    // 3. Heading strips `## ` prefix cleanly (even with `.header-section-number`)
    const headingMd = "## Methods overview {#sec-methods}";
    const hd = renderPreviewBlock(headingMd);
    const h2 = hd.root.querySelector("h2")!;
    const numSpan = domDoc.createElement("span");
    numSpan.className = "header-section-number";
    numSpan.textContent = "2.1";
    h2.insertBefore(domDoc.createTextNode(" "), h2.firstChild);
    h2.insertBefore(numSpan, h2.firstChild);
    const h2Text = h2.lastChild as Text;
    const h2Click = resolveMarkdownSelectionFromPreview(hd.root, hd.snapshot, {
      anchor: { node: h2Text, offset: "Methods ".length },
    });
    expect(h2Click).toEqual({
      anchor: headingMd.indexOf("overview"),
      head: headingMd.indexOf("overview"),
      protectedHit: false,
    });
  });

  test("PreviewCursorController mirrors non-collapsed selections as a DOM Range alongside the caret", () => {
    const win = new Window();
    const domDoc = win.document as unknown as Document;
    const md = createQuartoRenderer();
    const file = "paper.qmd";
    const sliceText = "Alpha beta gamma delta.";
    const rendered = renderQuartoChunk(md, sliceText, {
      manifest: makeManifest(),
      file,
      lineOffset: 1,
      lineEnd: 1,
      cellOccurrences: new Map(),
      liveCellIds: new Set(),
      activeEdit: { file, startLine: 1, endLine: 2, isEmpty: false },
      unsyncedCount: 0,
    });

    const previewRoot = domDoc.createElement("div");
    previewRoot.className = "prozen-split-preview";
    previewRoot.innerHTML = rendered.html;

    const ctrl = new PreviewCursorController();
    const start = sliceText.indexOf("beta");
    const end = start + "beta gamma".length;

    ctrl.sync(previewRoot, {
      file,
      sliceText,
      startLine: 1,
      endLine: 2,
      isEmpty: false,
      anchor: start,
      head: end,
    });

    expect(serializeWithCaret(previewRoot).trim()).toBe("Alpha beta gamma| delta.");
    expect(ctrl.getSelectionRange()?.toString()).toBe("beta gamma");

    // Collapsing selection clears the mirrored selection range while keeping the caret
    ctrl.sync(previewRoot, {
      file,
      sliceText,
      startLine: 1,
      endLine: 2,
      isEmpty: false,
      anchor: start,
      head: start,
    });
    expect(ctrl.getSelectionRange()).toBeNull();
    expect(serializeWithCaret(previewRoot).trim()).toBe("Alpha |beta gamma delta.");

    ctrl.clear();
    expect(ctrl.getSelectionRange()).toBeNull();
  });

  test("ProzenClient reactive preview click/drag syncs CodeMirror cursor and hides + Comment on edit", () => {
    const win = new Window({ url: "http://localhost:4321/" });
    const domGlobals = [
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
      "HTMLButtonElement",
      "HTMLDivElement",
      "HTMLSpanElement",
      "DocumentFragment",
      "Comment",
      "Text",
      "SVGElement",
      "Range",
      "MouseEvent",
      "KeyboardEvent",
      "Event",
      "CustomEvent",
      "MutationObserver",
      "getComputedStyle",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "localStorage",
      "sessionStorage",
    ] as const;

    const prevGlobals: Record<string, unknown> = {};
    for (const key of domGlobals) {
      prevGlobals[key] = (globalThis as Record<string, unknown>)[key];
      (globalThis as Record<string, unknown>)[key] = (win as unknown as Record<string, unknown>)[key];
    }

    try {
      const file = "paper.qmd";
      const regionId = makeRegionId(file, 0);
      const rawQmd = "First plain sentence with **bold** and $x = 2$ here.";

      win.document.body.innerHTML = `
        <main>
          <!-- prozen:region-start file="${file}" region="${regionId}" -->
          <p>First plain sentence with <strong>bold</strong> and <span class="math inline">x = 2</span> here.</p>
          <!-- prozen:region-end file="${file}" region="${regionId}" -->
        </main>
      `;

      const client = new ProzenClient({ autoConnect: false });
      client.bootLocalSandbox({
        manifest: makeManifest(),
        files: { [file]: rawQmd },
      });

      const domDoc = win.document as unknown as Document;
      const sel = (win.getSelection() as unknown as Selection)!;
      const MouseEventCtor = win.MouseEvent as unknown as typeof MouseEvent;

      const getActiveEditor = () =>
        (client as unknown as { activeEditor: ProzenBlockEditor | null }).activeEditor;
      const getCommentBtn = () =>
        domDoc.querySelector<HTMLButtonElement>(".prozen-selection-comment-btn")!;

      // 1. Click on plain word "sentence" in unopened block -> opens editor with cursor right there!
      const initialP = domDoc.querySelector<HTMLElement>(`[${MARKERS.editableAttr}="true"]`)!;
      const initialText = initialP.firstChild as Text;
      const sentenceIdx = initialText.data.indexOf("sentence");
      const clickRange = domDoc.createRange();
      clickRange.setStart(initialText, sentenceIdx);
      clickRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(clickRange);

      initialP.dispatchEvent(new MouseEventCtor("click", { bubbles: true, cancelable: true, button: 0 }));

      const editor = getActiveEditor();
      expect(editor).not.toBeNull();
      expect(editor!.getCursorSnapshot().head).toBe(rawQmd.indexOf("sentence"));

      // 2. Click inside **bold** in the active preview -> snaps cursor to beginning of **bold**
      const previewRoot = domDoc.querySelector<HTMLElement>(
        `#${MARKERS.editorSplitId} .prozen-split-preview`,
      )!;
      const strongEl = previewRoot.querySelector("strong")!;
      const strongText = strongEl.firstChild as Text;
      const boldRange = domDoc.createRange();
      boldRange.setStart(strongText, 2);
      boldRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(boldRange);

      strongEl.dispatchEvent(new MouseEventCtor("click", { bubbles: true, cancelable: true, button: 0 }));
      expect(editor!.getCursorSnapshot().anchor).toBe(rawQmd.indexOf("**bold**"));
      expect(editor!.getCursorSnapshot().head).toBe(rawQmd.indexOf("**bold**"));

      // 3. Click inside inline LaTeX `$x = 2$` -> snaps cursor to beginning of `$x = 2$`
      const mathEl = previewRoot.querySelector(".math")!;
      sel.removeAllRanges();
      mathEl.dispatchEvent(new MouseEventCtor("click", { bubbles: true, cancelable: true, button: 0 }));
      expect(editor!.getCursorSnapshot().anchor).toBe(rawQmd.indexOf("$x = 2$"));
      expect(editor!.getCursorSnapshot().head).toBe(rawQmd.indexOf("$x = 2$"));

      // 4. Drag-select plain text "plain" in active preview:
      //    - selects "plain" in CodeMirror
      //    - keeps "+ Comment" button visible (not suppressed!)
      //    - disappears immediately as soon as replacement text is typed!
      const previewP = previewRoot.querySelector("p")!;
      const previewFirstText = previewP.firstChild as Text;
      const plainIdx = previewFirstText.data.indexOf("plain");
      const dragRange = domDoc.createRange();
      dragRange.setStart(previewFirstText, plainIdx);
      dragRange.setEnd(previewFirstText, plainIdx + "plain".length);
      sel.removeAllRanges();
      sel.addRange(dragRange);

      previewP.dispatchEvent(new MouseEventCtor("mouseup", { bubbles: true, cancelable: true, button: 0 }));

      const snapAfterDrag = editor!.getCursorSnapshot();
      expect(snapAfterDrag.sliceText.slice(snapAfterDrag.anchor, snapAfterDrag.head)).toBe("plain");
      // "+ Comment" button is still shown
      expect(getCommentBtn().style.display).not.toBe("none");

      // Trailing click right after drag must NOT collapse the drag selection
      previewP.dispatchEvent(new MouseEventCtor("click", { bubbles: true, cancelable: true, button: 0 }));
      const snapAfterTrailingClick = editor!.getCursorSnapshot();
      expect(
        snapAfterTrailingClick.sliceText.slice(
          snapAfterTrailingClick.anchor,
          snapAfterTrailingClick.head,
        ),
      ).toBe("plain");

      // Typing replacement text into CodeMirror replaces "plain" -> "updated" AND hides "+ Comment"
      const cmView = (editor as unknown as { view: { dispatch: (spec: unknown) => void } }).view;
      cmView.dispatch({
        changes: {
          from: snapAfterDrag.anchor,
          to: snapAfterDrag.head,
          insert: "updated",
        },
        selection: { anchor: snapAfterDrag.anchor + "updated".length },
      });

      expect(editor!.getCursorSnapshot().sliceText).toBe(
        "First updated sentence with **bold** and $x = 2$ here.",
      );
      expect(getCommentBtn().style.display).toBe("none");
    } finally {
      for (const [k, v] of Object.entries(prevGlobals)) {
        (globalThis as Record<string, unknown>)[k] = v;
      }
    }
  });
});
