import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerToClientMessage } from "@prozen/shared";
import {
  computeRelativeRouteHref,
  extractProjectManifests,
} from "../cli/src/manifest.ts";
import { buildProjectShadow, inspectQuartoProject } from "../cli/src/quarto.ts";
import { ProzenServer, type BundledAssets, type ProjectPageRuntime } from "../cli/src/server.ts";

const DUMMY_ASSETS: BundledAssets = {
  clientJs: "// client.js",
  clientCss: "/* client.css */",
  katexCss: "/* katex.css */",
  getKatexFont: () => null,
};

describe("Phase 2.1: Cross-page manifest merging and _quarto.yml config watching", () => {
  test("computeRelativeRouteHref builds minimal relative links across nested routes", () => {
    expect(computeRelativeRouteHref("chapters/01.html", "chapters/01.html", "fig-a")).toBe("#fig-a");
    expect(computeRelativeRouteHref("chapters/02.html", "chapters/01.html", "fig-a")).toBe(
      "01.html#fig-a",
    );
    expect(computeRelativeRouteHref("chapters/02.html", "references.html", "ref-smith")).toBe(
      "../references.html#ref-smith",
    );
    expect(computeRelativeRouteHref("index.html", "chapters/01.html", "sec-intro")).toBe(
      "chapters/01.html#sec-intro",
    );
  });

  test("extractProjectManifests merges cross-chapter xrefs, anchors, and book-wide CSL citations with page-relative hrefs", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-xmanifest-"));
    try {
      mkdirSync(join(dir, "chapters"), { recursive: true });
      writeFileSync(
        join(dir, "_quarto.yml"),
        [
          "project:",
          "  type: book",
          "book:",
          "  chapters:",
          "    - index.qmd",
          "    - chapters/01-intro.qmd",
          "    - chapters/02-methods.qmd",
          "    - references.qmd",
          "bibliography: refs.bib",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "refs.bib"),
        "@article{smith2024, title={Great Paper}, author={Smith, Jane}, year={2024}}\n",
      );
      writeFileSync(join(dir, "index.qmd"), "# Preface\n\nOverview.\n");
      writeFileSync(join(dir, "chapters", "01-intro.qmd"), "# Intro {#sec-intro}\n\nFigure here.\n");
      writeFileSync(
        join(dir, "chapters", "02-methods.qmd"),
        "# Methods {#sec-methods}\n\nSee @fig-cases and @smith2024.\n",
      );
      writeFileSync(join(dir, "references.qmd"), "# References\n\n::: {#refs}\n:::\n");

      const project = inspectQuartoProject(dir, { skipQuartoCli: true })!;
      const shadow = buildProjectShadow(project);

      const pagesHtml: Record<string, string> = {
        "index.html": "<html><body><main><h1>Preface</h1></main></body></html>",
        "chapters/01-intro.html": [
          "<html><body><main>",
          '<section id="sec-intro" data-prozen-file="chapters/01-intro.qmd">',
          '<h1><span class="header-section-number">1</span> Intro</h1>',
          '<figure id="fig-cases"><figcaption>Figure 1.1: Weekly cases</figcaption></figure>',
          '<div id="custom-box">Custom box note</div>',
          "</section>",
          "</main></body></html>",
        ].join(""),
        "chapters/02-methods.html": [
          "<html><body><main>",
          '<section id="sec-methods" data-prozen-file="chapters/02-methods.qmd">',
          '<h1><span class="header-section-number">2</span> Methods</h1>',
          '<p>See <a href="01-intro.html#fig-cases" class="quarto-xref">Figure 1.1</a> and ',
          '<span class="citation" data-cites="smith2024">(Smith, 2024)</span>.</p>',
          "</section>",
          "</main></body></html>",
        ].join(""),
        "references.html": [
          "<html><body><main>",
          '<div id="refs" class="references csl-bib-body">',
          '<div id="ref-smith2024" class="csl-entry">Smith, J. (2024). Great Paper.</div>',
          "</div>",
          "</main></body></html>",
        ].join(""),
      };

      const manifests = extractProjectManifests(shadow, pagesHtml);
      const mIndex = manifests["index.html"]!;
      const mCh1 = manifests["chapters/01-intro.html"]!;
      const mCh2 = manifests["chapters/02-methods.html"]!;

      // Cross-chapter figure xref appears on every page with page-relative href
      expect(mCh1.xrefs["fig-cases"]?.href).toBe("#fig-cases");
      expect(mCh2.xrefs["fig-cases"]?.href).toBe("01-intro.html#fig-cases");
      expect(mCh2.xrefs["fig-cases"]?.label).toBe("Figure 1.1");
      expect(mIndex.xrefs["fig-cases"]?.href).toBe("chapters/01-intro.html#fig-cases");

      // Cross-chapter section & custom anchor merged everywhere
      expect(mCh2.xrefs["sec-intro"]?.href).toBe("01-intro.html#sec-intro");
      expect(mCh1.xrefs["sec-methods"]?.href).toBe("02-methods.html#sec-methods");
      expect(mCh2.anchors?.["custom-box"]?.label).toContain("Custom box note");

      // CSL citation from references.html upgrades bib-only entry and links relatively
      expect(mCh2.citations["smith2024"]?.fromBibOnly).toBe(false);
      expect(mCh2.citations["smith2024"]?.hoverHtml).toContain("Great Paper");
      expect(mCh2.citations["smith2024"]?.href).toBe("../references.html#ref-smith2024");
      expect(mIndex.citations["smith2024"]?.href).toBe("references.html#ref-smith2024");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("watching _quarto.yml marks configDirty and broadcasts project_config_changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-cfgwatch-"));
    try {
      const cfgPath = join(dir, "_quarto.yml");
      writeFileSync(cfgPath, "project:\n  type: website\nwebsite:\n  title: V1\n");
      writeFileSync(join(dir, "index.qmd"), "# Home\n\nHi.\n");

      const project = inspectQuartoProject(dir, { skipQuartoCli: true })!;
      const shadow = buildProjectShadow(project);
      const html = "<html><body><main><h1>Home</h1></main></body></html>";
      const manifests = extractProjectManifests(shadow, { "index.html": html });
      const pages: Record<string, ProjectPageRuntime> = {
        "index.html": {
          route: "index.html",
          sourceFile: "index.qmd",
          htmlContent: html,
          manifest: manifests["index.html"]!,
        },
      };

      const server = new ProzenServer({
        port: 0,
        htmlContent: html,
        manifest: manifests["index.html"]!,
        pages,
        defaultRoute: "index.html",
        watchedFiles: shadow.watchedFiles,
        watchedQmdFiles: shadow.watchedQmdFiles,
        watchedBibFiles: shadow.watchedBibFiles,
        assets: DUMMY_ASSETS,
        enableWatcher: true,
        onResync: async () => ({
          htmlContent: html,
          manifest: manifests["index.html"]!,
          pages,
          watchedFiles: shadow.watchedFiles,
          watchedQmdFiles: shadow.watchedQmdFiles,
          watchedBibFiles: shadow.watchedBibFiles,
        }),
      });

      const received: ServerToClientMessage[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/__prozen/ws?page=index.html`);
      try {
        await new Promise<void>((res) => ws.addEventListener("open", () => res()));
        ws.addEventListener("message", (ev) => {
          if (typeof ev.data === "string") {
            received.push(JSON.parse(ev.data) as ServerToClientMessage);
          }
        });
        ws.send(JSON.stringify({ type: "hello", role: "browser", crdt: false, page: "index.html" }));
        await new Promise((r) => setTimeout(r, 40));

        // Modify _quarto.yml on disk
        writeFileSync(cfgPath, "project:\n  type: website\nwebsite:\n  title: V2\n");
        await new Promise((r) => setTimeout(r, 150));

        const cfgMsg = received.find((m) => m.type === "project_config_changed");
        expect(cfgMsg).toBeDefined();
        if (cfgMsg && cfgMsg.type === "project_config_changed") {
          expect(cfgMsg.file).toBe("_quarto.yml");
        }
        expect(server.currentManifest.configDirty).toBe(true);
      } finally {
        ws.close();
        server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
