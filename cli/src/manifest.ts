import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import * as cheerio from "cheerio";
import {
  type AnchorInfo,
  type CitationInfo,
  type InlineInfo,
  type LuaFilterSidecar,
  type PreviewManifest,
  type RegionInfo,
  type XrefInfo,
  MANIFEST_VERSION,
  MARKERS,
  bibEntriesToCitations,
  normalizePageRoute,
  parseBibtex,
} from "@prozen/shared";
import {
  type ProjectShadowBuildResult,
  type ShadowBuildResult,
  toPosixRel,
} from "./quarto.ts";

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

const IGNORED_ANCHOR_ID_RE =
  /^(?:quarto-|prozen-|toc-|TOC$|title-block-header$|refs$|ref-|fn\d+$|fnref\d+$|cb\d+|footnotes$|navbar$|site_libs|quarto-content$)/;

const IGNORED_ANCHOR_ANCESTORS =
  "#quarto-sidebar, #quarto-margin-sidebar, #quarto-header, header#title-block-header, nav#TOC, #refs, .references, section.footnotes, script, style, svg";

function truncateAnchorLabel(raw: string, maxLen = 72): string | undefined {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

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

  // 2. Cross-references & custom HTML anchors
  const xrefs: Record<string, XrefInfo> = {};
  const anchors: Record<string, AnchorInfo> = {};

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
    const owningFile = attrFile || $el.closest(`[${MARKERS.fileAttr}]`).attr(MARKERS.fileAttr) || undefined;

    const { type, defaultPrefix } = inferXrefType(id);
    if (type === "other") {
      if (
        !IGNORED_ANCHOR_ID_RE.test(id) &&
        $el.closest(IGNORED_ANCHOR_ANCESTORS).length === 0 &&
        !anchors[id]
      ) {
        const tag = el.type === "tag" ? el.tagName.toLowerCase() : undefined;
        if (tag !== "script" && tag !== "style" && tag !== "svg" && tag !== "link" && tag !== "meta") {
          const headingText = $el.find("> h1, > h2, > h3, > h4, > h5, > h6").first().text();
          const label = truncateAnchorLabel(headingText || $el.text());
          anchors[id] = {
            id,
            label,
            tag,
            file: owningFile,
          };
        }
      }
      return;
    }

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
        if (owningFile && !existing.file) existing.file = owningFile;
      } else {
        xrefs[id] = {
          id,
          type: "eq",
          label: rawNum ? `Equation ${rawNum}` : "Equation",
          number: rawNum,
          href: `#${id}`,
          file: owningFile,
        };
      }
      return;
    }

    if (xrefs[id]) {
      if (owningFile && !xrefs[id]!.file) xrefs[id]!.file = owningFile;
      if ((type === "fig" || type === "tbl") && !xrefs[id]!.title) {
        const capText = $el.find("figcaption, caption").first().text();
        xrefs[id]!.title = truncateAnchorLabel(capText);
      }
      return;
    }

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
          title: truncateAnchorLabel(capText),
          file: owningFile,
        };
      }
    } else if (type === "sec") {
      const headingEl = $el.find("> h1, > h2, > h3, > h4, > h5, > h6").first();
      const numText = $el
        .find("> h1 .header-section-number, > h2 .header-section-number, > h3 .header-section-number, > h4 .header-section-number, .header-section-number")
        .first()
        .text()
        .trim();
      const headingRaw = headingEl.text().replace(/\s+/g, " ").trim();
      const headingTitle = numText && headingRaw.startsWith(numText)
        ? headingRaw.slice(numText.length).trim()
        : headingRaw;
      if (numText) {
        xrefs[id] = {
          id,
          type: "sec",
          label: `Section ${numText}`,
          number: numText,
          href: `#${id}`,
          title: truncateAnchorLabel(headingTitle),
          file: owningFile,
        };
      } else {
        xrefs[id] = {
          id,
          type: "sec",
          label: headingTitle || id,
          href: `#${id}`,
          title: truncateAnchorLabel(headingTitle),
          file: owningFile,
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
        title: truncateAnchorLabel(titleText),
        file: owningFile,
      };
    }
  });

  // 2c. Merge sidecar sections (fills in region sectionIds, titles, files & unreferenced sections/anchors)
  if (sidecar) {
    for (const sec of sidecar.sections) {
      addSectionToRegion(sec.file, sec.region, sec.id);
      if (!sec.id) continue;
      if (sec.id.startsWith("sec-")) {
        const existing = xrefs[sec.id];
        if (existing) {
          if (sec.title && !existing.title) existing.title = truncateAnchorLabel(sec.title);
          if (sec.file && !existing.file) existing.file = sec.file;
        } else {
          xrefs[sec.id] = {
            id: sec.id,
            type: "sec",
            label: sec.title || sec.id,
            href: `#${sec.id}`,
            title: truncateAnchorLabel(sec.title),
            file: sec.file,
          };
        }
      } else if (!IGNORED_ANCHOR_ID_RE.test(sec.id) && !xrefs[sec.id]) {
        const existing = anchors[sec.id];
        anchors[sec.id] = {
          id: sec.id,
          label: truncateAnchorLabel(sec.title) ?? existing?.label,
          tag: existing?.tag ?? `h${sec.level || 2}`,
          file: sec.file ?? existing?.file,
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
    anchors,
    citations,
  };
}

/**
 * Compute a clean relative href from `fromRoute` to `targetRoute#anchorId`.
 * Returns `#anchorId` when both routes are the same page.
 */
export function computeRelativeRouteHref(
  fromRoute: string,
  targetRoute: string,
  anchorId: string,
): string {
  const fromNorm = normalizePageRoute(fromRoute);
  const targetNorm = normalizePageRoute(targetRoute);
  const cleanAnchor = anchorId.replace(/^#/, "");
  if (fromNorm === targetNorm) {
    return `#${cleanAnchor}`;
  }
  const fromDir = posix.dirname(fromNorm);
  const relPath = posix.relative(fromDir === "." ? "" : fromDir, targetNorm);
  return `${relPath}#${cleanAnchor}`;
}

/**
 * Extract page manifests for an entire Quarto website/book project and merge
 * cross-page `xrefs`, `anchors`, and `citations` so every page can autocomplete
 * and link directly to figures, tables, sections, equations, and bibliography
 * entries defined on any other page/chapter.
 */
export function extractProjectManifests(
  projectShadow: ProjectShadowBuildResult,
  pagesHtml: Record<string, string>,
  sidecars: Record<string, LuaFilterSidecar | null> = {},
): Record<string, PreviewManifest> {
  const projectDir = projectShadow.project.projectDir;
  const perPageRaw: Record<string, PreviewManifest> = {};
  const pageDefinedIds = new Map<string, Set<string>>();
  const pageDefinedRefs = new Map<string, Set<string>>();

  // 1. Extract individual page manifests and detect which page actually defines each DOM id / #ref-*
  for (const route of projectShadow.pageOrder) {
    const entry = projectShadow.pages[route];
    const html = pagesHtml[route];
    if (!entry || html === undefined) continue;
    perPageRaw[route] = extractManifest(entry.shadow, html, sidecars[route] ?? null);

    const $ = cheerio.load(html);
    const idSet = new Set<string>();
    $("[id]").each((_, el) => {
      const id = $(el).attr("id");
      if (id) idSet.add(id);
    });
    pageDefinedIds.set(route, idSet);

    const refSet = new Set<string>();
    $("#refs .csl-entry[id^='ref-'], .references .csl-entry[id^='ref-']").each((_, el) => {
      const id = $(el).attr("id");
      if (id) refSet.add(id.replace(/^ref-/, ""));
    });
    pageDefinedRefs.set(route, refSet);
  }

  // 2. Merge project-wide xrefs, anchors, and citations along with their owning route
  const mergedXrefs: Record<string, { info: XrefInfo; ownerRoute: string; definedOnOwner: boolean }> = {};
  const mergedAnchors: Record<string, { info: AnchorInfo; ownerRoute: string }> = {};
  const mergedCitations: Record<string, { info: CitationInfo; ownerRoute?: string }> = {};

  // Start with project-level .bib files
  for (const [key, cite] of Object.entries(loadBibCitations(projectShadow.watchedBibFiles))) {
    mergedCitations[key] = { info: cite };
  }

  for (const route of projectShadow.pageOrder) {
    const raw = perPageRaw[route];
    if (!raw) continue;
    const definedIds = pageDefinedIds.get(route) ?? new Set<string>();
    const definedRefs = pageDefinedRefs.get(route) ?? new Set<string>();

    for (const [id, xref] of Object.entries(raw.xrefs)) {
      const isDefinedHere = definedIds.has(id);
      const existing = mergedXrefs[id];
      if (!existing) {
        mergedXrefs[id] = { info: { ...xref }, ownerRoute: route, definedOnOwner: isDefinedHere };
      } else {
        // Prefer the page that actually defines the target element as ownerRoute
        const ownerRoute = !existing.definedOnOwner && isDefinedHere ? route : existing.ownerRoute;
        const definedOnOwner = existing.definedOnOwner || isDefinedHere;
        mergedXrefs[id] = {
          ownerRoute,
          definedOnOwner,
          info: {
            ...existing.info,
            ...xref,
            number: existing.info.number ?? xref.number,
            title: existing.info.title ?? xref.title,
            file: isDefinedHere ? (xref.file ?? existing.info.file) : (existing.info.file ?? xref.file),
            // Keep authoritative numbered label if either side has one
            label:
              /\d/.test(existing.info.label) && !/\d/.test(xref.label)
                ? existing.info.label
                : xref.label || existing.info.label,
          },
        };
      }
    }

    for (const [id, anchor] of Object.entries(raw.anchors ?? {})) {
      if (!mergedAnchors[id] || definedIds.has(id)) {
        mergedAnchors[id] = { info: { ...anchor }, ownerRoute: route };
      }
    }

    for (const [key, cite] of Object.entries(raw.citations)) {
      const isRefDefinedHere = definedRefs.has(key);
      const existing = mergedCitations[key];
      if (!existing) {
        mergedCitations[key] = {
          info: { ...cite },
          ownerRoute: isRefDefinedHere ? route : undefined,
        };
      } else {
        const upgradeRich = existing.info.fromBibOnly && !cite.fromBibOnly;
        mergedCitations[key] = {
          ownerRoute: isRefDefinedHere ? route : existing.ownerRoute,
          info: upgradeRich
            ? { ...existing.info, ...cite }
            : {
                ...cite,
                ...existing.info,
                hoverHtml:
                  !cite.fromBibOnly && existing.info.fromBibOnly
                    ? cite.hoverHtml
                    : existing.info.hoverHtml,
              },
        };
      }
    }
  }

  // 3. Emit page-specific manifests with page-relative cross-page hrefs
  const allWatchedRel = projectShadow.watchedFiles.map((abs) => toPosixRel(projectDir, abs));
  const result: Record<string, PreviewManifest> = {};

  for (const route of projectShadow.pageOrder) {
    const raw = perPageRaw[route];
    if (!raw) continue;

    const pageXrefs: Record<string, XrefInfo> = {};
    for (const [id, { info, ownerRoute }] of Object.entries(mergedXrefs)) {
      pageXrefs[id] = {
        ...info,
        href: computeRelativeRouteHref(route, ownerRoute, id),
      };
    }

    const pageAnchors: Record<string, AnchorInfo> = {};
    for (const [id, { info }] of Object.entries(mergedAnchors)) {
      pageAnchors[id] = { ...info };
    }

    const pageCitations: Record<string, CitationInfo> = {};
    for (const [key, { info, ownerRoute }] of Object.entries(mergedCitations)) {
      pageCitations[key] = {
        ...info,
        href: ownerRoute
          ? computeRelativeRouteHref(route, ownerRoute, `ref-${key}`)
          : info.href,
      };
    }

    result[route] = {
      ...raw,
      docDir: projectDir,
      projectDir,
      projectType: projectShadow.project.projectType,
      pageRoute: route,
      pages: projectShadow.pageRoutes,
      watchedFiles: allWatchedRel,
      xrefs: pageXrefs,
      anchors: pageAnchors,
      citations: pageCitations,
    };
  }

  return result;
}
