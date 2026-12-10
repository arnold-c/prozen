import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MARKERS } from "@prozen/shared";
import { buildShadowDocument } from "../cli/src/quarto.ts";

const basicPaper = resolve(import.meta.dir, "../fixtures/basic-paper/paper.qmd");

describe("buildShadowDocument", () => {
  test("expands includes, discovers bib/css, wraps visible cells and inlines, skips hidden cells", () => {
    const shadow = buildShadowDocument(basicPaper);

    expect(shadow.rootRelFile).toBe("paper.qmd");
    expect(shadow.watchedQmdFiles).toHaveLength(3);
    expect(shadow.watchedBibFiles).toHaveLength(1);
    expect(shadow.watchedCssFiles).toHaveLength(1);

    // Root file has 2 interleaved prose chunks; each include has 1 prose chunk
    expect(shadow.regions["paper.qmd"]).toHaveLength(2);
    expect(shadow.regions["sections/_intro.qmd"]).toHaveLength(1);
    expect(shadow.regions["sections/_results.qmd"]).toHaveLength(1);

    // Only the visible fig-cases cell should be wrapped (not the #| include: false setup cell)
    const cells = Object.values(shadow.cells);
    expect(cells).toHaveLength(1);
    expect(cells[0]!.file).toBe("sections/_results.qmd");
    expect(cells[0]!.lang).toBe("julia");

    // Inline expressions should be wrapped in Pandoc spans
    expect(Object.keys(shadow.inlineSources)).toHaveLength(2);
    expect(shadow.shadowContent).toContain(`.${MARKERS.inlineClass}`);
    expect(shadow.shadowContent).toContain(`${MARKERS.regionStartPrefix} file="sections/_results.qmd"`);
    expect(shadow.shadowContent).toContain(`${MARKERS.cellStartPrefix} id="${cells[0]!.id}"`);
    // Hidden setup cell still appears verbatim for Pass 1 execution
    expect(shadow.shadowContent).toContain("using Statistics");
  });

  test("throws a clear error on circular includes", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-cycle-"));
    try {
      writeFileSync(join(dir, "a.qmd"), "{{< include b.qmd >}}\n");
      writeFileSync(join(dir, "b.qmd"), "{{< include a.qmd >}}\n");
      expect(() => buildShadowDocument(join(dir, "a.qmd"))).toThrow(/Circular/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves nested includes relative to root docDir and leading-slash projectDir", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-nested-"));
    try {
      const { mkdirSync } = require("node:fs") as typeof import("node:fs");
      mkdirSync(join(dir, "docs", "sections"), { recursive: true });
      mkdirSync(join(dir, "docs", "diagrams"), { recursive: true });
      mkdirSync(join(dir, "shared"), { recursive: true });

      writeFileSync(join(dir, "_quarto.yml"), "project:\n  type: default\n");
      writeFileSync(
        join(dir, "docs", "paper.qmd"),
        "---\ntitle: Nested\n---\n\n{{< include sections/_methods.qmd >}}\n",
      );
      writeFileSync(
        join(dir, "docs", "sections", "_methods.qmd"),
        "## Methods\n\n{{< include diagrams/_workflow.qmd >}}\n\n{{< include /shared/_note.qmd >}}\n",
      );
      writeFileSync(join(dir, "docs", "diagrams", "_workflow.qmd"), "Diagram content here.\n");
      writeFileSync(join(dir, "shared", "_note.qmd"), "Project-root shared note.\n");

      const shadow = buildShadowDocument(join(dir, "docs", "paper.qmd"));
      expect(shadow.watchedQmdFiles).toHaveLength(4);
      expect(shadow.regions["diagrams/_workflow.qmd"]).toHaveLength(1);
      expect(shadow.regions["../shared/_note.qmd"]).toHaveLength(1);
      expect(shadow.shadowContent).toContain("Diagram content here.");
      expect(shadow.shadowContent).toContain("Project-root shared note.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves custom HTML format and keeps div-embedded includes balanced as live slots", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-ext-fmt-"));
    try {
      const { mkdirSync } = require("node:fs") as typeof import("node:fs");
      mkdirSync(join(dir, "diagrams"), { recursive: true });

      writeFileSync(
        join(dir, "report.qmd"),
        [
          "---",
          "title: Custom Format",
          "format:",
          "  report-theme-html:",
          "    toc-depth: 2",
          "---",
          "",
          "::: {#fig-flow .diagram-figure}",
          "",
          "{{< include diagrams/_flow.qmd >}}",
          "",
          "Diagram caption.",
          ":::",
        ].join("\n"),
      );
      writeFileSync(join(dir, "diagrams", "_flow.qmd"), "```{=html}\n<svg></svg>\n```\n");

      const shadow = buildShadowDocument(join(dir, "report.qmd"));
      expect(shadow.targetFormat).toBe("report-theme-html");
      // The div-embedded include must NOT split report.qmd mid-div
      expect(shadow.regions["report.qmd"]).toHaveLength(1);
      expect(shadow.shadowContent).toContain(`${MARKERS.cellStartPrefix} id="inc_`);
      expect(shadow.shadowContent).toContain("<svg></svg>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects knitr engine for bare `r expr` inlines while respecting jupyter/engine overrides and OJS cells", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-langs-"));
    try {
      const { mkdirSync } = require("node:fs") as typeof import("node:fs");
      mkdirSync(join(dir, "sections"), { recursive: true });

      // 1. Auto-detected knitr via `{r}` in an included file enables bare `r expr` in root prose
      writeFileSync(
        join(dir, "r-paper.qmd"),
        "---\ntitle: R Paper\n---\n\nCount is `r nrow(df)`.\n\n{{< include sections/_r.qmd >}}\n",
      );
      writeFileSync(
        join(dir, "sections", "_r.qmd"),
        "```{r, include=F}\ndf <- mtcars\n```\n\n```{r}\nplot(df)\n```\n",
      );
      const rShadow = buildShadowDocument(join(dir, "r-paper.qmd"));
      expect(rShadow.knitrInlineR).toBe(true);
      expect(Object.values(rShadow.inlineSources)).toContain("nrow(df)");
      expect(rShadow.shadowContent).toContain("[`r nrow(df)`]{.");
      // Only the visible `{r}` cell should be wrapped (`include=F` setup cell skipped)
      expect(Object.keys(rShadow.cells)).toHaveLength(1);

      // 2. Explicit `engine: knitr` enables bare `r expr` even with no code blocks
      writeFileSync(
        join(dir, "knitr-only.qmd"),
        "---\ntitle: Inline Only\nengine: knitr\n---\n\nValue is `r 2 + 2`.\n",
      );
      const knitrOnly = buildShadowDocument(join(dir, "knitr-only.qmd"));
      expect(knitrOnly.knitrInlineR).toBe(true);
      expect(Object.values(knitrOnly.inlineSources)).toContain("2 + 2");

      // 3. Explicit `jupyter: ir` disables bare `r expr` so literal `r = 5` is untouched
      writeFileSync(
        join(dir, "ir-jupyter.qmd"),
        "---\ntitle: IRkernel\njupyter: ir\n---\n\nLiteral `r = 5` and inline `{r} 2 + 2`.\n\n```{r}\nx <- 1\n```\n",
      );
      const irShadow = buildShadowDocument(join(dir, "ir-jupyter.qmd"));
      expect(irShadow.knitrInlineR).toBe(false);
      expect(Object.values(irShadow.inlineSources)).toEqual(["2 + 2"]);

      // 4. OJS hidden cell (`//| include: false`), visible cell, and inline `{ojs}`
      writeFileSync(
        join(dir, "ojs-doc.qmd"),
        [
          "---",
          "title: OJS Doc",
          "---",
          "",
          "```{ojs}",
          "//| include: false",
          "hiddenVal = 1",
          "```",
          "",
          "Radius is `{ojs} radius`.",
          "",
          "```{ojs}",
          "viewof radius = Inputs.range([1, 10])",
          "```",
        ].join("\n"),
      );
      const ojsShadow = buildShadowDocument(join(dir, "ojs-doc.qmd"));
      expect(ojsShadow.knitrInlineR).toBe(false);
      expect(Object.values(ojsShadow.cells)).toHaveLength(1);
      expect(Object.values(ojsShadow.cells)[0]!.lang).toBe("ojs");
      expect(Object.values(ojsShadow.inlineSources)).toEqual(["radius"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
