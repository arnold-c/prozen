import { describe, expect, test } from "bun:test";
import {
  computeCellHash,
  computeInlineHash,
  isCellHidden,
  parseExecutableFenceLang,
  parseFrontmatterSpan,
  scanInlineExecutions,
  scanQuartoDocument,
  sha256,
  splitByIncludes,
} from "@prozen/shared";

describe("sha256", () => {
  test("matches FIPS 180-4 test vectors", () => {
    expect(sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256("hello 🌍")).toBe(
      new Bun.CryptoHasher("sha256").update("hello 🌍").digest("hex"),
    );
  });
});

describe("parseExecutableFenceLang", () => {
  test("recognizes executable Quarto fences", () => {
    expect(parseExecutableFenceLang("{julia}")).toBe("julia");
    expect(parseExecutableFenceLang("{python}")).toBe("python");
    expect(parseExecutableFenceLang("{r, echo=FALSE}")).toBe("r");
    expect(parseExecutableFenceLang("{ojs}")).toBe("ojs");
  });

  test("ignores non-executable display/escaped/raw fences", () => {
    expect(parseExecutableFenceLang("{{julia}}")).toBeNull();
    expect(parseExecutableFenceLang("{.julia}")).toBeNull();
    expect(parseExecutableFenceLang("{#id .python}")).toBeNull();
    expect(parseExecutableFenceLang("{=html}")).toBeNull();
    expect(parseExecutableFenceLang("julia")).toBeNull();
    expect(parseExecutableFenceLang("")).toBeNull();
  });
});

describe("isCellHidden", () => {
  test("detects Quarto #| include: false, OJS //|, Mermaid %%|, and knitr include=FALSE/F", () => {
    expect(isCellHidden("{julia}", "#| include: false\nx = 1")).toBe(true);
    expect(isCellHidden("{python}", "\n#| echo: false\n#| include: false # comment\nx = 1")).toBe(true);
    expect(isCellHidden("{r, include=FALSE}", "x <- 1")).toBe(true);
    expect(isCellHidden("{r, include=F}", "x <- 1")).toBe(true);
    expect(isCellHidden("{r, include=FOO}", "x <- 1")).toBe(false);
    expect(isCellHidden("{ojs}", "//| include: false // hidden\nx = 1")).toBe(true);
    expect(isCellHidden("{mermaid}", "%%| include: false\ngraph TD\n  A --> B")).toBe(true);
    expect(isCellHidden("{julia}", "x = 1\n#| include: false")).toBe(false);
    expect(isCellHidden("{julia}", "#| include: true\nx = 1")).toBe(false);
  });
});

describe("scanInlineExecutions", () => {
  test("finds inline code while skipping math, HTML tags/comments, and escaped ticks", () => {
    const src = [
      "Valid: `{julia} round(x, digits=2)` and `` `{r} nrow(df)` ``.",
      "Inline math: $f(`{julia} ignored_math`)$ and display:",
      "$$",
      "y = `{python} ignored_display`",
      "$$",
      "<!-- `{julia} ignored_comment` -->",
      `<div data-x="\`{julia} ignored_attr\`">text</div>`,
      "Escaped: `{{julia}} not_exec` and `{.julia} display_only` and \\`{julia} escaped\\`.",
      "Comparison x < 5 still allows `{python} 1 + 1` after it.",
    ].join("\n");

    const matches = scanInlineExecutions(src);
    expect(matches.map((m) => `${m.lang}:${m.expr}`)).toEqual([
      "julia:round(x, digits=2)",
      "python:1 + 1",
    ]);
    expect(matches[0]!.hash).toBe(computeInlineHash("julia", "round(x, digits=2)"));
  });

  test("supports classic knitr `r expr` inline syntax only when allowBareR is enabled", () => {
    const src = [
      "Rows: `r nrow(df)` and unified `{r} nrow(df)`.",
      "Escaped: ``r nrow(df)`` and `` `r nrow(df)` ``.",
      "Non-code: `r`, `return x`, `R nrow(df)`.",
    ].join("\n");

    const disabled = scanInlineExecutions(src, { allowBareR: false });
    expect(disabled.map((m) => `${m.lang}:${m.expr}`)).toEqual(["r:nrow(df)"]);

    const enabled = scanInlineExecutions(src, { allowBareR: true });
    expect(enabled.map((m) => `${m.lang}:${m.expr}`)).toEqual(["r:nrow(df)", "r:nrow(df)"]);
    // Both syntaxes hash identically
    expect(enabled[0]!.hash).toBe(enabled[1]!.hash);
    expect(enabled[0]!.hash).toBe(computeInlineHash("r", "nrow(df)"));
  });
});

describe("scanQuartoDocument & splitByIncludes", () => {
  test("tracks duplicate cell occurrences and normalizes line endings", () => {
    const doc = [
      "---",
      "title: Demo",
      "---",
      "",
      "```{julia}",
      "plot(x)",
      "```",
      "",
      "````{julia}",
      "plot(x)\r\n",
      "````",
    ].join("\r\n");

    const fm = parseFrontmatterSpan(doc);
    expect(fm).not.toBeNull();
    expect(fm!.yaml).toBe("title: Demo");

    const scanned = scanQuartoDocument(doc);
    expect(scanned.cells).toHaveLength(2);
    expect(scanned.cells[0]!.hash).toBe(scanned.cells[1]!.hash);
    expect(scanned.cells[0]!.hash).toBe(computeCellHash("{julia}", "plot(x)"));
    expect(scanned.cells[0]!.occurrence).toBe(0);
    expect(scanned.cells[1]!.occurrence).toBe(1);
    expect(scanned.cells[0]!.cellId).not.toBe(scanned.cells[1]!.cellId);
  });

  test("splits root file by includes while ignoring includes inside fenced blocks", () => {
    const doc = [
      "---",
      "title: Root",
      "---",
      "Prose A",
      "```markdown",
      "{{< include fake.qmd >}}",
      "```",
      "{{< include sections/_a.qmd >}}",
      "Prose B",
      '{{< include "sections/_b.qmd" >}}',
    ].join("\n");

    const { chunks } = splitByIncludes(doc);
    expect(chunks.map((c) => (c.type === "include" ? `inc:${c.targetPath}` : `prose:${c.chunkIndex}`))).toEqual([
      "prose:0",
      "inc:sections/_a.qmd",
      "prose:1",
      "inc:sections/_b.qmd",
    ]);
  });
});
