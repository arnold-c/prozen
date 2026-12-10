import { describe, expect, test } from "bun:test";
import {
  type PreviewManifest,
  MANIFEST_VERSION,
  computeCellHash,
  computeInlineHash,
  makeCellId,
  makeInlineId,
} from "@prozen/shared";
import { createQuartoRenderer, renderQuartoChunk } from "../client/src/renderer.ts";

function makeTestManifest(): PreviewManifest {
  const inlineHash = computeInlineHash("julia", "estimate_ratio(:mosquito)");
  const inlineId = makeInlineId(inlineHash);

  return {
    version: MANIFEST_VERSION,
    rootFile: "paper.qmd",
    projectDir: "/tmp/paper",
    docDir: "/tmp/paper",
    renderedAt: "2026-12-09T00:00:00Z",
    watchedFiles: ["paper.qmd"],
    regions: {},
    cells: {},
    inlines: {
      [inlineId]: {
        hash: inlineId,
        html: "2.19 (90% CrI 2.03–2.35)",
        source: "estimate_ratio(:mosquito)",
      },
    },
    xrefs: {
      "fig-cases": { id: "fig-cases", type: "fig", label: "Figure 3", number: "3", href: "#fig-cases" },
      "eq-thermal": { id: "eq-thermal", type: "eq", label: "Equation 1", number: "1", href: "#eq-thermal" },
    },
    citations: {
      mordecai2013: {
        key: "mordecai2013",
        inline: "Mordecai et al. (2013)",
        paren: "Mordecai et al., 2013",
        href: "#ref-mordecai2013",
        hoverHtml: '<div class="csl-entry">Mordecai (2013)</div>',
      },
      smith2020: {
        key: "smith2020",
        inline: "Smith & Jones (2020)",
        paren: "Smith & Jones, 2020",
        href: "#ref-smith2020",
        hoverHtml: '<div class="csl-entry">Smith (2020)</div>',
      },
    },
  };
}

describe("Quarto client renderer", () => {
  const md = createQuartoRenderer();

  test("resolves cached cells, hidden cells, unsynced cells, inlines, xrefs, citations, KaTeX, callouts, and table captions", () => {
    const manifest = makeTestManifest();
    const cachedCellHash = computeCellHash("{julia}", "plot_cases()");
    const cachedCellId = makeCellId(cachedCellHash, 0);

    const src = [
      "## Results {#sec-res}",
      "",
      "```{julia}",
      "#| include: false",
      "setup_stuff()",
      "```",
      "",
      "Ratio is `{julia} estimate_ratio(:mosquito)` and new is `{julia} new_expr()`.",
      "",
      "See @fig-cases, @fig-missing, @mordecai2013, and [see @mordecai2013; @smith2020, p. 4].",
      "Email test@example.com stays intact.",
      "",
      "$$",
      "R_0 = \\alpha + \\beta",
      "$$ {#eq-thermal}",
      "",
      "$$ x = 1 $$ {#eq-brand-new}",
      "",
      "```{julia}",
      "plot_cases()",
      "```",
      "",
      "```{python}",
      "new_plot()",
      "```",
      "",
      "::: {.callout-note title=\"Important\"}",
      "Inline math $a^2 + b^2 = c^2$.",
      ":::",
      "",
      "| A | B |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      ": Summary table {#tbl-summary}",
    ].join("\n");

    const res = renderQuartoChunk(md, src, {
      manifest,
      file: "sections/_results.qmd",
      lineOffset: 10,
      cellOccurrences: new Map(),
      liveCellIds: new Set([cachedCellId]),
      unsyncedCount: 0,
    });

    // Cached cell emits live cell wrapper slot; hidden cell emits nothing; new cell emits unsynced banner
    expect(res.html).toContain(`data-prozen-cell-id="${cachedCellId}"`);
    expect(res.html).not.toContain("setup_stuff()");
    expect(res.html).toContain("prozen-unsynced-cell");
    expect(res.html).toContain("Modified/new {python} cell");

    // Inlines
    expect(res.html).toContain("2.19 (90% CrI 2.03–2.35)");
    expect(res.html).toContain("[unsynced: new_expr()]");

    // Xrefs & citations
    expect(res.html).toContain('<a href="#fig-cases" class="quarto-xref">Figure 3</a>');
    expect(res.html).toContain("[?@fig-missing]");
    expect(res.html).toContain("Mordecai et al. (2013)");
    expect(res.html).toContain("Smith &amp; Jones, 2020");
    expect(res.html).toContain("test@example.com");

    // Math with KaTeX and preserved equation tags
    expect(res.html).toContain('id="eq-thermal"');
    expect(res.html).toContain("katex");
    expect(res.html).toContain("(1)");
    expect(res.html).toContain("(*)");

    // Callout div & table caption
    expect(res.html).toContain("callout-note");
    expect(res.html).toContain("Important");
    expect(res.html).toContain('<table id="tbl-summary"');
    expect(res.html).toContain("<caption>Summary table</caption>");

    // Source line mapping includes lineOffset (10)
    expect(res.html).toContain('data-prozen-line="10"');

    // Unsynced items: new_expr(), @fig-missing, #eq-brand-new, new_plot() = 4
    expect(res.unsyncedCount).toBe(4);
  });

  test("renders classic knitr `r expr` inlines when manifest.knitrInlineR is true and leaves them literal otherwise", () => {
    const rInlineId = makeInlineId(computeInlineHash("r", "nrow(mtcars)"));
    const baseManifest = makeTestManifest();
    baseManifest.inlines[rInlineId] = {
      hash: rInlineId,
      html: "32",
      source: "nrow(mtcars)",
    };

    const src = "Rows: `r nrow(mtcars)`, new: `r ncol(mtcars)`, escaped: ``r nrow(mtcars)``.";

    // Disabled (e.g., Julia/Python doc): bare `r ...` renders as literal <code>
    const nonKnitr = renderQuartoChunk(md, src, {
      manifest: { ...baseManifest, knitrInlineR: false },
      file: "paper.qmd",
      lineOffset: 1,
      cellOccurrences: new Map(),
      liveCellIds: new Set(),
      unsyncedCount: 0,
    });
    expect(nonKnitr.html).toContain("<code>r nrow(mtcars)</code>");
    expect(nonKnitr.unsyncedCount).toBe(0);

    // Enabled (knitr doc): single-tick bare `r ...` resolves cached output & flags unsynced new exprs
    const knitrRes = renderQuartoChunk(md, src, {
      manifest: { ...baseManifest, knitrInlineR: true },
      file: "paper.qmd",
      lineOffset: 1,
      cellOccurrences: new Map(),
      liveCellIds: new Set(),
      unsyncedCount: 0,
    });
    expect(knitrRes.html).toContain(`data-prozen-hash="${rInlineId}">32</span>`);
    expect(knitrRes.html).toContain("[unsynced: ncol(mtcars)]");
    expect(knitrRes.html).toContain("<code>r nrow(mtcars)</code>"); // double-backtick escaped stays literal
    expect(knitrRes.unsyncedCount).toBe(1);
  });
});
