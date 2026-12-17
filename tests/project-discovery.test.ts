import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARKERS, normalizePageRoute } from "@prozen/shared";
import { parseCliArgs, resolveCliTargetMode } from "../cli/src/main.ts";
import {
  buildProjectShadow,
  buildShadowDocument,
  computePageRoute,
  inspectQuartoProject,
} from "../cli/src/quarto.ts";

describe("Phase 1.1: Protocol route normalization and Quarto project discovery", () => {
  test("normalizePageRoute normalizes leading slashes, directory trails, queries, and hashes", () => {
    expect(normalizePageRoute("/")).toBe("index.html");
    expect(normalizePageRoute("")).toBe("index.html");
    expect(normalizePageRoute("/index.html")).toBe("index.html");
    expect(normalizePageRoute("/chapters/01-intro.html?foo=1#sec-bg")).toBe(
      "chapters/01-intro.html",
    );
    expect(normalizePageRoute("/posts/hello-world/")).toBe("posts/hello-world/index.html");
    expect(normalizePageRoute("posts\\nested\\page.html")).toBe("posts/nested/page.html");
  });

  test("inspectQuartoProject parses book chapters, parts, appendices, output-dir, and resources", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-book-"));
    try {
      mkdirSync(join(dir, "chapters"), { recursive: true });
      mkdirSync(join(dir, "_includes"), { recursive: true });

      writeFileSync(
        join(dir, "_quarto.yml"),
        [
          "project:",
          "  type: book",
          "  output-dir: docs",
          "book:",
          "  title: My Quarto Book",
          "  chapters:",
          "    - index.qmd",
          "    - part: Foundations",
          "      chapters:",
          "        - chapters/01-intro.qmd",
          "        - chapters/02-methods.qmd",
          "  appendices:",
          "    - appendix.qmd",
          "bibliography: refs.bib",
          "format:",
          "  html:",
          "    css: styles.css",
        ].join("\n"),
      );
      writeFileSync(join(dir, "refs.bib"), "@article{smith2024, title={Test}, author={Smith}, year={2024}}\n");
      writeFileSync(join(dir, "styles.css"), "body { color: #111; }\n");
      writeFileSync(join(dir, "index.qmd"), "# Preface {.unnumbered}\n\nWelcome.\n");
      writeFileSync(
        join(dir, "chapters", "01-intro.qmd"),
        "---\ntitle: Introduction\n---\n\n{{< include /_includes/shared.qmd >}}\n",
      );
      writeFileSync(
        join(dir, "chapters", "02-methods.qmd"),
        "# Methods {#sec-methods}\n\n{{< include /_includes/shared.qmd >}}\n",
      );
      writeFileSync(join(dir, "appendix.qmd"), "# Appendix\n\nExtra tables.\n");
      writeFileSync(join(dir, "_includes", "shared.qmd"), "Shared prose snippet.\n");

      const info = inspectQuartoProject(dir, { skipQuartoCli: true });
      expect(info).not.toBeNull();
      expect(info!.projectType).toBe("book");
      expect(info!.outputDirRel).toBe("docs");
      expect(info!.title).toBe("My Quarto Book");
      expect(info!.bibFiles).toEqual([join(dir, "refs.bib")]);
      expect(info!.cssFiles).toEqual([join(dir, "styles.css")]);
      expect(info!.inputFiles).toEqual([
        join(dir, "index.qmd"),
        join(dir, "chapters", "01-intro.qmd"),
        join(dir, "chapters", "02-methods.qmd"),
        join(dir, "appendix.qmd"),
      ]);

      // buildProjectShadow keys every file & region relative to projectDir
      const projShadow = buildProjectShadow(info!);
      expect(projShadow.defaultRoute).toBe("index.html");
      expect(projShadow.pageOrder).toEqual([
        "index.html",
        "chapters/01-intro.html",
        "chapters/02-methods.html",
        "appendix.html",
      ]);
      expect(projShadow.pages["chapters/01-intro.html"]!.title).toBe("Introduction");
      expect(projShadow.pages["chapters/02-methods.html"]!.title).toBe("Methods");
      expect(projShadow.pages["chapters/01-intro.html"]!.shadow.rootRelFile).toBe(
        "chapters/01-intro.qmd",
      );
      expect(
        projShadow.pages["chapters/01-intro.html"]!.shadow.shadowContent,
      ).toContain(`${MARKERS.regionStartPrefix} file="_includes/shared.qmd"`);
      // Shared include maps to both chapters that include it
      expect(projShadow.fileToRoutes["_includes/shared.qmd"]).toEqual([
        "chapters/01-intro.html",
        "chapters/02-methods.html",
      ]);
      // _quarto.yml is included in watchedFiles
      expect(projShadow.watchedFiles).toContain(join(dir, "_quarto.yml"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("inspectQuartoProject discovers website pages ignoring underscore/dot dirs and output-dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-site-"));
    try {
      mkdirSync(join(dir, "posts", "first"), { recursive: true });
      mkdirSync(join(dir, "_includes"), { recursive: true });
      mkdirSync(join(dir, "_site"), { recursive: true });

      writeFileSync(
        join(dir, "_quarto.yml"),
        "project:\n  type: website\nwebsite:\n  title: Demo Site\n",
      );
      writeFileSync(join(dir, "index.qmd"), "---\ntitle: Home\n---\n\nHello.\n");
      writeFileSync(join(dir, "about.qmd"), "---\ntitle: About\n---\n\nAbout me.\n");
      writeFileSync(join(dir, "posts", "first", "index.qmd"), "---\ntitle: First Post\n---\n\nPost body.\n");
      writeFileSync(join(dir, "_includes", "partial.qmd"), "Should not be a top-level page.\n");
      writeFileSync(join(dir, "_site", "stale.qmd"), "Should be ignored.\n");

      const info = inspectQuartoProject(join(dir, "about.qmd"), { skipQuartoCli: true });
      expect(info).not.toBeNull();
      expect(info!.projectType).toBe("website");
      expect(info!.outputDirRel).toBe("_site");
      expect(info!.inputFiles.map((p) => computePageRoute(info!.projectDir, p))).toEqual([
        "index.html",
        "about.html",
        "posts/first/index.html",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("buildShadowDocument supports keyRootDir while keeping default docDir behavior", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-keyroot-"));
    try {
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "sub", "page.qmd"), "# Hi\n\nBody text.\n");

      const defaultShadow = buildShadowDocument(join(dir, "sub", "page.qmd"));
      expect(defaultShadow.rootRelFile).toBe("page.qmd");
      expect(Object.keys(defaultShadow.regions)).toEqual(["page.qmd"]);

      const projectKeyed = buildShadowDocument(join(dir, "sub", "page.qmd"), {
        keyRootDir: dir,
      });
      expect(projectKeyed.rootRelFile).toBe("sub/page.qmd");
      expect(Object.keys(projectKeyed.regions)).toEqual(["sub/page.qmd"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseCliArgs and resolveCliTargetMode handle directories, _quarto.yml, --project, and --single", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-cli-mode-"));
    try {
      mkdirSync(join(dir, "chapters"), { recursive: true });
      writeFileSync(
        join(dir, "_quarto.yml"),
        "project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n    - chapters/ch1.qmd\n",
      );
      writeFileSync(join(dir, "index.qmd"), "# Index\n");
      writeFileSync(join(dir, "chapters", "ch1.qmd"), "# Chapter 1\n");

      // 1. Directory target -> project mode
      const dirArgs = parseCliArgs([dir, "--reuse-site", join(dir, "_book")]);
      expect(dirArgs.reuseSiteDir).toBe(join(dir, "_book"));
      const resolvedDir = resolveCliTargetMode(dirArgs, { skipQuartoCli: true });
      expect(resolvedDir.kind).toBe("project");

      // 2. Chapter file inside a book -> auto project mode with initialRoute
      const chArgs = parseCliArgs([join(dir, "chapters", "ch1.qmd")]);
      const resolvedAuto = resolveCliTargetMode(chArgs, { skipQuartoCli: true });
      expect(resolvedAuto.kind).toBe("project");
      if (resolvedAuto.kind === "project") {
        expect(resolvedAuto.initialRoute).toBe("chapters/ch1.html");
      }

      // 3. --single overrides auto project mode
      const singleArgs = parseCliArgs([join(dir, "chapters", "ch1.qmd"), "--single"]);
      const resolvedSingle = resolveCliTargetMode(singleArgs, { skipQuartoCli: true });
      expect(resolvedSingle.kind).toBe("single");

      // 4. Combining --project and --single fails fast
      expect(() => parseCliArgs([dir, "--project", "--single"])).toThrow(/Cannot combine/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
