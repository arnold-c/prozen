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
});
