import { existsSync, readFileSync } from "node:fs";
import * as cheerio from "cheerio";
import {
  type CitationInfo,
  type InlineInfo,
  type LuaFilterSidecar,
  type PreviewManifest,
  type RegionInfo,
  type XrefInfo,
  MANIFEST_VERSION,
  MARKERS,
  bibEntriesToCitations,
  parseBibtex,
} from "@prozen/shared";
import { type ShadowBuildResult, toPosixRel } from "./quarto.ts";

const XREF_PREFIXES: Array<[string, XrefInfo["type"], string]> = [
  ["fig-", "fig", "Figure"],
  ["tbl-", "tbl", "Table"],
  ["eq-", "eq", "Equation"],
  ["sec-", "sec", "Section"],
  ["lst-", "lst", "Listing"],
  ["thm-", "thm", "Theorem"],
  ["lem-", "lem", "Lemma"],
  ["cor-", "cor", "Corollary"],
  ["prp-", "prp", "Proposition"],
  ["cnj-", "cnj", "Conjecture"],
  ["def-", "def", "Definition"],
  ["exm-", "exm", "Example"],
  ["exr-", "exr", "Exercise"],
];

function inferXrefType(id: string): { type: XrefInfo["type"]; defaultPrefix: string } {
  for (const [prefix, type, label] of XREF_PREFIXES) {
    if (id.startsWith(prefix)) {
      return { type, defaultPrefix: label };
    }
  }
  return { type: "other", defaultPrefix: "" };
}

/**
 * Parse all `.bib` files into approximate citation entries.
 */
export function loadBibCitations(bibFiles: string[]): Record<string, CitationInfo> {
  const merged: Record<string, CitationInfo> = {};
  for (const bibPath of bibFiles) {
    if (!existsSync(bibPath)) continue;
    try {
      const content = readFileSync(bibPath, "utf8");
      const entries = parseBibtex(content);
      Object.assign(merged, bibEntriesToCitations(entries));
    } catch {
      // Skip unreadable bib files gracefully
    }
  }
  return merged;
}

/**
 * Build a `PreviewManifest` by combining Pass-1 shadow metadata, the rendered Pass-1 HTML,
 * optional Lua filter sidecar, and parsed `.bib` files.
 */
export function extractManifest(
  shadow: ShadowBuildResult,
  htmlContent: string,
  sidecar: LuaFilterSidecar | null = null,
): PreviewManifest {
  const $ = cheerio.load(htmlContent);

  // Deep-clone regions so we can enrich sectionIds without mutating shadow
  const regions: Record<string, RegionInfo[]> = {};
  for (const [file, list] of Object.entries(shadow.regions)) {
    regions[file] = list.map((r) => ({ ...r, sectionIds: [...r.sectionIds] }));
  }

  const addSectionToRegion = (file: string | undefined, regionId: string | undefined, secId: string) => {
    if (!file || !regionId || !secId) return;
    const list = regions[file];
    if (!list) return;
    const target = list.find((r) => r.regionId === regionId);
    if (target && !target.sectionIds.includes(secId)) {
      target.sectionIds.push(secId);
    }
  };

  // 1. Inline evaluated code outputs
  const inlines: Record<string, InlineInfo> = {};
  $(`.${MARKERS.inlineClass}[${MARKERS.inlineHashAttr}], [${MARKERS.inlineHashAttr}]`).each((_, el) => {
    const $el = $(el);
    const hashId = $el.attr(MARKERS.inlineHashAttr);
    if (!hashId) return;
    if (!inlines[hashId]) {
      inlines[hashId] = {
        hash: hashId,
        html: ($el.html() ?? "").trim(),
        source: shadow.inlineSources[hashId] ?? "",
      };
    }
  });

  // 2. Cross-references
  const xrefs: Record<string, XrefInfo> = {};

  // 2a. Scrape Quarto's own rendered xref links (authoritative labels)
  $("a.quarto-xref[href^='#']").each((_, el) => {
    const $a = $(el);
    const href = $a.attr("href") ?? "";
    const id = href.slice(1);
    if (!id) return;
    const label = $a.text().replace(/\s+/g, " ").trim();
    if (!label) return;
    const { type } = inferXrefType(id);
    const numMatch = label.match(/(\d+(?:\.\d+)*)\s*$/);
    xrefs[id] = {
      id,
      type,
      label,
      number: numMatch ? numMatch[1] : undefined,
      href,
    };
  });

  // 2b. Scrape target elements for unreferenced figures, tables, equations, sections, theorems
  $("[id]").each((_, el) => {
    const $el = $(el);
    const id = $el.attr("id");
    if (!id) return;

    // Track section -> region mapping if annotated by Lua filter
    const attrFile = $el.attr(MARKERS.fileAttr);
    const attrRegion = $el.attr(MARKERS.regionAttr);
    if (attrFile && attrRegion) {
      addSectionToRegion(attrFile, attrRegion, id);
    }

    const { type, defaultPrefix } = inferXrefType(id);
    if (type === "other") return;

    // Extract equation numbers even if an xref link already existed (to populate `number` for KaTeX \tag)
    if (type === "eq") {
      const text = $el.text();
      const eqNoEl = $el.find(".eqno").first().text().trim();
      const rawNum =
        eqNoEl.match(/\((\d+(?:\.\d+)*)\)/)?.[1] ??
        text.match(/\\tag\{([^}]+)\}/)?.[1] ??
        text.match(/\((\d+(?:\.\d+)*)\)\s*$/)?.[1];

      const existing = xrefs[id];
      if (existing) {
        if (rawNum && !existing.number) existing.number = rawNum;
      } else {
        xrefs[id] = {
          id,
          type: "eq",
          label: rawNum ? `Equation ${rawNum}` : "Equation",
          number: rawNum,
          href: `#${id}`,
        };
      }
      return;
    }

    if (xrefs[id]) return;

    if (type === "fig" || type === "tbl") {
      const capText = $el.find("figcaption, caption").first().text().replace(/\s+/g, " ").trim();
      const m = capText.match(new RegExp(`^(${defaultPrefix}\\s+[A-Za-z0-9.]+)`));
      if (m) {
        const label = m[1]!;
        const numMatch = label.match(/([A-Za-z0-9.]+)$/);
        xrefs[id] = {
          id,
          type,
          label,
          number: numMatch?.[1],
          href: `#${id}`,
        };
      }
    } else if (type === "sec") {
      const numText = $el.find("> h1 .header-section-number, > h2 .header-section-number, > h3 .header-section-number, > h4 .header-section-number, .header-section-number").first().text().trim();
      if (numText) {
        xrefs[id] = {
          id,
          type: "sec",
          label: `Section ${numText}`,
          number: numText,
          href: `#${id}`,
        };
      } else {
        const heading = $el.find("> h1, > h2, > h3, > h4, > h5, > h6").first().text().replace(/\s+/g, " ").trim();
        xrefs[id] = {
          id,
          type: "sec",
          label: heading || id,
          href: `#${id}`,
        };
      }
    } else {
      const titleText = $el.find(".theorem-title, figcaption, .caption").first().text().replace(/\s+/g, " ").trim();
      const m = titleText.match(new RegExp(`^(${defaultPrefix}\\s+[A-Za-z0-9.]+)`));
      xrefs[id] = {
        id,
        type,
        label: m ? m[1]! : defaultPrefix,
        href: `#${id}`,
      };
    }
  });

  // 2c. Merge sidecar sections (fills in region sectionIds & any unreferenced sections)
  if (sidecar) {
    for (const sec of sidecar.sections) {
      addSectionToRegion(sec.file, sec.region, sec.id);
      if (sec.id && !xrefs[sec.id] && sec.id.startsWith("sec-")) {
        xrefs[sec.id] = {
          id: sec.id,
          type: "sec",
          label: sec.title || sec.id,
          href: `#${sec.id}`,
        };
      }
    }
  }

  // 3. Citations: start with BibTeX fallback, then upgrade with Pass-1 CSL output
  const citations: Record<string, CitationInfo> = loadBibCitations(shadow.watchedBibFiles);

  // 3a. Scrape rendered bibliography entries (`#refs .csl-entry`) for exact hoverHtml
  $("#refs .csl-entry[id^='ref-'], .references .csl-entry[id^='ref-']").each((_, el) => {
    const $el = $(el);
    const fullId = $el.attr("id") ?? "";
    const key = fullId.replace(/^ref-/, "");
    if (!key) return;
    const hoverHtml = $.html(el);
    const existing = citations[key];
    if (existing) {
      existing.hoverHtml = hoverHtml;
      existing.fromBibOnly = false;
    } else {
      const text = $el.text().replace(/\s+/g, " ").trim();
      const authorPart = text.split(/[(.]/)[0]?.trim() || key;
      const yearMatch = text.match(/\((\d{4}[a-z]?)\)/);
      const year = yearMatch ? yearMatch[1] : "n.d.";
      citations[key] = {
        key,
        inline: `${authorPart} (${year})`,
        paren: `${authorPart}, ${year}`,
        href: `#ref-${key}`,
        hoverHtml,
        fromBibOnly: false,
      };
    }
  });

  // 3b. Scrape existing in-text/parenthetical citation spans for exact CSL author-year strings
  $("span.citation[data-cites]").each((_, el) => {
    const $span = $(el);
    const cites = ($span.attr("data-cites") ?? "").trim().split(/\s+/).filter(Boolean);
    if (cites.length !== 1) return;
    const key = cites[0]!;
    const text = $span.text().replace(/\s+/g, " ").trim();
    if (!text) return;

    const existing = citations[key];
    const isParen = text.startsWith("(") && text.endsWith(")");
    const stripped = isParen ? text.slice(1, -1).trim() : text;

    if (existing) {
      if (isParen) {
        existing.paren = stripped;
      } else if (/\(\d{4}[a-z]?\)/.test(text)) {
        existing.inline = text;
      }
      existing.fromBibOnly = false;
    } else {
      citations[key] = {
        key,
        inline: isParen ? stripped.replace(/,\s*(\d{4}[a-z]?)$/, " ($1)") : text,
        paren: isParen ? stripped : text.replace(/\s*\((\d{4}[a-z]?)\)$/, ", $1"),
        href: `#ref-${key}`,
        hoverHtml: `<div class="csl-entry">${text}</div>`,
        fromBibOnly: false,
      };
    }
  });

  return {
    version: MANIFEST_VERSION,
    rootFile: shadow.rootRelFile,
    projectDir: shadow.projectDir,
    docDir: shadow.docDir,
    renderedAt: new Date().toISOString(),
    watchedFiles: shadow.watchedFiles.map((abs) => toPosixRel(shadow.docDir, abs)),
    regions,
    knitrInlineR: shadow.knitrInlineR,
    cells: shadow.cells,
    inlines,
    xrefs,
    citations,
  };
}
