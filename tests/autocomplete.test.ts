import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
  type PreviewManifest,
  MANIFEST_VERSION,
  Y,
  awarenessProtocol,
  getOrCreateFileText,
} from "@prozen/shared";
import {
  createProzenCompletionSources,
  evaluateCompletionSources,
  isInsideInlineCode,
  scanMarkdownFileTargets,
} from "../client/src/autocomplete.ts";
import { ProzenBlockEditor } from "../client/src/editor.ts";

function makeManifest(overrides: Partial<PreviewManifest> = {}): PreviewManifest {
  return {
    version: MANIFEST_VERSION,
    rootFile: "paper.qmd",
    projectDir: "/tmp",
    docDir: "/tmp",
    renderedAt: "2026-12-12T00:00:00Z",
    watchedFiles: ["paper.qmd", "sections/_methods.qmd"],
    regions: {},
    cells: {},
    inlines: {},
    xrefs: {
      "sec-intro": {
        id: "sec-intro",
        type: "sec",
        label: "Section 1",
        number: "1",
        href: "#sec-intro",
        title: "Introduction",
        file: "paper.qmd",
      },
      "fig-cases": {
        id: "fig-cases",
        type: "fig",
        label: "Figure 1",
        number: "1",
        href: "#fig-cases",
        title: "Figure 1: Observed case counts",
        file: "sections/_methods.qmd",
      },
      "tbl-params": {
        id: "tbl-params",
        type: "tbl",
        label: "Table 1",
        number: "1",
        href: "#tbl-params",
        file: "sections/_methods.qmd",
      },
      "eq-r0": {
        id: "eq-r0",
        type: "eq",
        label: "Equation 1",
        number: "1",
        href: "#eq-r0",
        file: "sections/_methods.qmd",
      },
    },
    anchors: {
      "custom-callout": {
        id: "custom-callout",
        label: "Sensitivity Note",
        tag: "div",
        file: "sections/_methods.qmd",
      },
    },
    citations: {
      mordecai2013: {
        key: "mordecai2013",
        inline: "Mordecai et al. (2013)",
        paren: "Mordecai et al., 2013",
        href: "#ref-mordecai2013",
        hoverHtml: '<div class="csl-entry">Mordecai et al. (2013). <em>Ecology Letters</em>.</div>',
        title: "Optimal temperature for malaria transmission",
      },
      muller2024: {
        key: "muller2024",
        inline: "Muller (2024)",
        paren: "Muller, 2024",
        href: "#ref-muller2024",
        hoverHtml: '<div class="csl-entry">Muller (2024). Climate Dynamics.</div>',
        fromBibOnly: true,
      },
    },
    ...overrides,
  };
}

async function withHappyDom<T>(fn: (win: Window) => Promise<T> | T): Promise<T> {
  const win = new Window();
  const keys = [
    "window",
    "Window",
    "document",
    "Document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLDivElement",
    "HTMLSpanElement",
    "HTMLButtonElement",
    "Text",
    "Range",
    "Selection",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "KeyboardEvent",
    "MouseEvent",
    "Event",
  ] as const;

  const prev: Record<string, unknown> = {};
  for (const k of keys) {
    prev[k] = (globalThis as Record<string, unknown>)[k];
    (globalThis as Record<string, unknown>)[k] = (win as unknown as Record<string, unknown>)[k];
  }
  try {
    return await fn(win);
  } finally {
    for (const k of keys) {
      (globalThis as Record<string, unknown>)[k] = prev[k];
    }
    win.close();
  }
}

describe("Browser editor autocomplete (citations, xrefs, anchors, footnotes, cross-file includes)", () => {
  test("scanMarkdownFileTargets extracts xrefs, custom HTML/Pandoc anchors, cell labels, and footnotes", () => {
    const md = [
      "---",
      "title: Demo",
      "---",
      "",
      "## Methods {#sec-methods}",
      "",
      "### Notes {#notes-anchor}",
      "",
      '::: {#custom-box title="Important Box"}',
      'Body text with <span id="inline-html-id">HTML target</span> and [span label]{#pandoc-span}.',
      ":::",
      "",
      "$$ R_0 = \\beta / \\gamma $$ {#eq-r0}",
      "",
      "| A | B |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      ": Parameter summary {#tbl-summary}",
      "",
      "```{julia}",
      "#| label: fig-live-plot",
      "#| fig-cap: Live figure caption",
      "plot(1:10)",
      "```",
      "",
      "```html",
      '<div id="ignored-inside-fence">Ignore me</div>',
      "```",
      "",
      'Inline code `<span id="ignored-inline">nope</span>` should be skipped.',
      "",
      "[^fn-caveat]: Sensitivity analysis excludes missing observations.",
    ].join("\n");

    const scanned = scanMarkdownFileTargets("sections/_methods.qmd", md);

    expect(scanned.xrefs.get("sec-methods")?.title).toBe("Methods");
    expect(scanned.xrefs.get("eq-r0")?.type).toBe("eq");
    expect(scanned.xrefs.get("tbl-summary")?.title).toBe("Parameter summary");
    expect(scanned.xrefs.get("fig-live-plot")?.title).toBe("Live figure caption");

    expect(scanned.anchors.get("notes-anchor")?.label).toBe("Notes");
    expect(scanned.anchors.get("custom-box")?.label).toBe("Important Box");
    expect(scanned.anchors.get("inline-html-id")?.label).toBe("HTML target");
    expect(scanned.anchors.get("pandoc-span")?.label).toBe("span label");
    expect(scanned.anchors.has("ignored-inside-fence")).toBe(false);
    expect(scanned.anchors.has("ignored-inline")).toBe(false);

    expect(scanned.footnotes.get("fn-caveat")?.preview).toContain("Sensitivity analysis");
    expect(scanned.footnotes.get("fn-caveat")?.file).toBe("sections/_methods.qmd");
  });

  test("isInsideInlineCode accurately detects inline backtick spans", () => {
    expect(isInsideInlineCode("See `@fig-1", 10)).toBe(true);
    expect(isInsideInlineCode("See `code` and @fig-1", 20)).toBe(false);
    expect(isInsideInlineCode("Double ``backtick ` @x", 22)).toBe(true);
    expect(isInsideInlineCode("Double ``backtick`` @x", 22)).toBe(false);
  });

  test("completes @ citations and cross-references across included files and skips emails/code", () => {
    const doc = new Y.Doc();
    getOrCreateFileText(doc, "paper.qmd", "# Intro {#sec-intro}\n\nSee @");
    getOrCreateFileText(
      doc,
      "sections/_methods.qmd",
      "## Live Unsynced Section {#sec-new-method}\n\n$$ y = mx + b $$ {#eq-linear}\n",
    );

    let manifest = makeManifest();
    const sources = createProzenCompletionSources({
      doc,
      currentFile: "paper.qmd",
      getManifest: () => manifest,
    });

    // Bare `@` returns both manifest citations/xrefs and live cross-file xrefs
    const atRes = evaluateCompletionSources(sources, "See @");
    expect(atRes).not.toBeNull();
    const labels = atRes!.options.map((o) => o.label);
    expect(labels).toContain("@mordecai2013");
    expect(labels).toContain("@muller2024");
    expect(labels).toContain("@sec-intro");
    expect(labels).toContain("@fig-cases");
    expect(labels).toContain("@tbl-params");
    expect(labels).toContain("@eq-r0");
    // Live unsynced targets from included file
    expect(labels).toContain("@sec-new-method");
    expect(labels).toContain("@eq-linear");

    const figOpt = atRes!.options.find((o) => o.label === "@fig-cases")!;
    expect(figOpt.detail).toContain("Figure 1");
    expect(figOpt.detail).toContain("sections/_methods.qmd");

    const unsyncedOpt = atRes!.options.find((o) => o.label === "@sec-new-method")!;
    expect(unsyncedOpt.detail).toContain("unsynced");
    expect(unsyncedOpt.detail).toContain("sections/_methods.qmd");

    // Bracketed citation boosts citations
    const bracketRes = evaluateCompletionSources(sources, "As shown [@mord");
    expect(bracketRes).not.toBeNull();
    const citeOpt = bracketRes!.options.find((o) => o.label === "@mordecai2013")!;
    const xrefOpt = bracketRes!.options.find((o) => o.label === "@sec-intro")!;
    expect(citeOpt.boost ?? 0).toBeGreaterThan(xrefOpt.boost ?? 0);

    // Live `citations_update` swap is immediately reflected via getManifest()
    manifest = makeManifest({
      citations: {
        ...manifest.citations,
        newpaper2026: {
          key: "newpaper2026",
          inline: "Newpaper (2026)",
          paren: "Newpaper, 2026",
          href: "#ref-newpaper2026",
          hoverHtml: "<div>Newpaper (2026). Fresh result.</div>",
        },
      },
    });
    const refreshed = evaluateCompletionSources(sources, "See @newp");
    expect(refreshed?.options.map((o) => o.label)).toContain("@newpaper2026");

    // Must NOT trigger inside email addresses or inline code spans
    expect(evaluateCompletionSources(sources, "Contact alice@uni")).toBeNull();
    expect(evaluateCompletionSources(sources, "Use `@fig-cases")).toBeNull();
  });

  test("completes ](# fragment links for custom HTML id=* anchors and xrefs across includes", () => {
    const doc = new Y.Doc();
    getOrCreateFileText(doc, "paper.qmd", '<a id="local-top">Top</a>\n\nSee [here](#');
    getOrCreateFileText(
      doc,
      "sections/_methods.qmd",
      '<span id="remote-html-anchor">Sensitivity details</span>\n',
    );

    const sources = createProzenCompletionSources({
      doc,
      currentFile: "paper.qmd",
      getManifest: () => makeManifest(),
    });

    const res = evaluateCompletionSources(sources, "See [details](#");
    expect(res).not.toBeNull();
    const labels = res!.options.map((o) => o.label);
    expect(labels).toContain("#local-top");
    expect(labels).toContain("#remote-html-anchor");
    expect(labels).toContain("#custom-callout");
    expect(labels).toContain("#sec-intro");
    expect(labels).toContain("#fig-cases");

    const remoteHtml = res!.options.find((o) => o.label === "#remote-html-anchor")!;
    expect(remoteHtml.detail).toContain("Sensitivity details");
    expect(remoteHtml.detail).toContain("sections/_methods.qmd");

    // Local anchor should not repeat current filename
    const localAnchor = res!.options.find((o) => o.label === "#local-top")!;
    expect(localAnchor.detail).not.toContain("paper.qmd");
  });

  test("completes [^ footnotes across included files", () => {
    const doc = new Y.Doc();
    getOrCreateFileText(doc, "paper.qmd", "Text.\n\n[^local-note]: Local explanation.\n");
    getOrCreateFileText(
      doc,
      "sections/_methods.qmd",
      "[^methods-note]: Cross-file methodology footnote.\n",
    );

    const sources = createProzenCompletionSources({
      doc,
      currentFile: "paper.qmd",
      getManifest: () => makeManifest(),
    });

    const res = evaluateCompletionSources(sources, "As noted[^");
    expect(res).not.toBeNull();
    const labels = res!.options.map((o) => o.label);
    expect(labels).toEqual(["[^local-note]", "[^methods-note]"]);

    const remoteFn = res!.options.find((o) => o.label === "[^methods-note]")!;
    expect(remoteFn.detail).toContain("Cross-file methodology footnote.");
    expect(remoteFn.detail).toContain("sections/_methods.qmd");

    // Does not trigger when editing an existing footnote definition header at column 0
    expect(evaluateCompletionSources(sources, "[^local-note]: body", 8)).toBeNull();
  });

  test("ProzenBlockEditor wires keymap precedence: Escape closes popup before editor, Tab/accept inserts completion", async () => {
    await withHappyDom(async (win) => {
      const doc = new Y.Doc();
      const yText = getOrCreateFileText(doc, "paper.qmd", "See @mor");
      const awareness = new awarenessProtocol.Awareness(doc);

      let closeCount = 0;
      let navCount = 0;

      const editor = new ProzenBlockEditor({
        doc,
        awareness,
        file: "paper.qmd",
        yText,
        startLine: 1,
        endLine: 2,
        layout: "split",
        getManifest: () => makeManifest(),
        user: { name: "Tester", color: "#2563eb" },
        initialCursor: "end",
        onRangeChange: () => {},
        onToggleLayout: () => {},
        onClose: () => {
          closeCount++;
        },
        onNavigateSibling: () => {
          navCount++;
        },
      });
      document.body.appendChild(editor.rootEl);

      const waitForStatus = async (expected: "active" | "pending" | null) => {
        for (let i = 0; i < 40; i++) {
          if (editor.getAutocompleteStatus() === expected) return;
          await Bun.sleep(10);
        }
      };

      try {
        // Trigger completion explicitly and allow CM6's source resolution timer to settle
        editor.startAutocomplete();
        await waitForStatus("active");
        expect(editor.getAutocompleteStatus()).toBe("active");

        const contentDom = editor.getContentDOM();

        // ArrowDown while completion popup is open must NOT jump to sibling block
        contentDom.dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }) as unknown as Event,
        );
        expect(navCount).toBe(0);

        // First Escape closes completion popup without closing the block editor
        contentDom.dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
        );
        expect(editor.getAutocompleteStatus()).toBeNull();
        expect(closeCount).toBe(0);

        // Re-open and accept completion (bound to Tab & Enter)
        editor.startAutocomplete();
        await waitForStatus("active");
        expect(editor.getAutocompleteStatus()).toBe("active");
        // Wait past CM6's interactionDelay (40ms) guard against accidental immediate accept
        await Bun.sleep(55);
        expect(editor.acceptAutocomplete()).toBe(true);
        expect(editor.getSliceText()).toBe("See @mordecai2013");

        // Escape with no active popup closes the block editor
        contentDom.dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event,
        );
        expect(closeCount).toBe(1);
      } finally {
        editor.destroy();
      }
    });
  });
});
