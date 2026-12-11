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
} from "../client/src/preview-cursor.ts";
import { createQuartoRenderer, renderQuartoChunk } from "../client/src/renderer.ts";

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
