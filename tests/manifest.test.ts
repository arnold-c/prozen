import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { computeInlineHash, makeInlineId } from "@prozen/shared";
import { buildShadowDocument } from "../cli/src/quarto.ts";
import { extractManifest } from "../cli/src/manifest.ts";

const basicPaper = resolve(import.meta.dir, "../fixtures/basic-paper/paper.qmd");

describe("extractManifest", () => {
  test("scrapes Pass-1 HTML inlines, xrefs, equations, CSL citations, and merges BibTeX fallbacks", () => {
    const shadow = buildShadowDocument(basicPaper);
    const inlineBaselineId = makeInlineId(computeInlineHash("julia", "estimate_ratio(:baseline)"));
    const inlineRatioId = makeInlineId(computeInlineHash("julia", "estimate_ratio(:mosquito_to_human)"));

    const syntheticHtml = `<!doctype html>
<html>
<body>
  <section id="sec-intro" data-prozen-file="sections/_intro.qmd" data-prozen-region="${shadow.regions["sections/_intro.qmd"]![0]!.regionId}">
    <h2><span class="header-section-number">1</span> Introduction</h2>
    <p>
      As shown by <span class="citation" data-cites="mordecai2013"><a href="#ref-mordecai2013">Mordecai et al. (2013)</a></span>,
      baseline is <span class="prozen-inline" data-prozen-hash="${inlineBaselineId}">1.42</span>.
      See <a href="#fig-cases" class="quarto-xref">Figure 1</a>.
    </p>
  </section>
  <section id="sec-results" data-prozen-file="sections/_results.qmd" data-prozen-region="${shadow.regions["sections/_results.qmd"]![0]!.regionId}">
    <h2><span class="header-section-number">2</span> Results</h2>
    <p>Ratio: <span class="prozen-inline" data-prozen-hash="${inlineRatioId}">2.19 (90% CrI 2.03–2.35)</span></p>
    <span id="eq-thermal" class="math display">R_0(T) <span class="eqno">(1)</span></span>
    <div id="fig-cases"><figure><figcaption>Figure 1: Observed and fitted case counts.</figcaption></figure></div>
    <div id="tbl-estimates"><table><caption>Table 1: Posterior parameter summaries</caption></table></div>
    <p><span id="custom-note">Important methodological caveat</span></p>
    <div id="appendix-notes"><h3>Appendix Notes</h3></div>
  </section>
  <nav id="TOC"><div id="toc-intro">TOC</div></nav>
  <div id="quarto-sidebar"><div id="sidebar-item">Sidebar</div></div>
  <div id="refs" class="references">
    <div id="ref-mordecai2013" class="csl-entry">Mordecai, E. A., et al. (2013). Optimal temperature...</div>
  </div>
</body>
</html>`;

    const manifest = extractManifest(shadow, syntheticHtml, {
      sections: [
        { id: "sec-intro", title: "Introduction", level: 2, file: "sections/_intro.qmd", region: shadow.regions["sections/_intro.qmd"]![0]!.regionId },
      ],
      equations: [{ id: "eq-thermal" }],
    });

    expect(manifest.inlines[inlineBaselineId]?.html).toBe("1.42");
    expect(manifest.inlines[inlineRatioId]?.html).toBe("2.19 (90% CrI 2.03–2.35)");
    expect(manifest.xrefs["fig-cases"]?.label).toBe("Figure 1");
    expect(manifest.xrefs["tbl-estimates"]?.label).toBe("Table 1");
    expect(manifest.xrefs["eq-thermal"]?.number).toBe("1");
    expect(manifest.xrefs["sec-intro"]?.label).toBe("Section 1");
    expect(manifest.xrefs["sec-intro"]?.title).toBe("Introduction");
    expect(manifest.xrefs["sec-results"]?.label).toBe("Section 2");

    // Custom HTML anchors captured while Quarto/TOC/refs chrome is filtered out
    expect(manifest.anchors?.["custom-note"]?.label).toBe("Important methodological caveat");
    expect(manifest.anchors?.["custom-note"]?.file).toBe("sections/_results.qmd");
    expect(manifest.anchors?.["appendix-notes"]?.tag).toBe("div");
    expect(manifest.anchors?.["TOC"]).toBeUndefined();
    expect(manifest.anchors?.["toc-intro"]).toBeUndefined();
    expect(manifest.anchors?.["sidebar-item"]).toBeUndefined();
    expect(manifest.anchors?.["ref-mordecai2013"]).toBeUndefined();
    expect(manifest.anchors?.["sec-intro"]).toBeUndefined();

    // CSL-upgraded entry
    expect(manifest.citations.mordecai2013?.fromBibOnly).toBe(false);
    expect(manifest.citations.mordecai2013?.hoverHtml).toContain("Optimal temperature");
    // Uncited BibTeX entry still available for live typing!
    expect(manifest.citations.muller2024?.fromBibOnly).toBe(true);
    expect(manifest.citations.muller2024?.inline).toBe("Muller (2024)");

    // Region sectionIds populated
    expect(manifest.regions["sections/_intro.qmd"]![0]!.sectionIds).toContain("sec-intro");
  });
});
