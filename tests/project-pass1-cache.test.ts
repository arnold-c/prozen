import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MARKERS } from "@prozen/shared";
import { LUA_FILTER_SOURCE } from "../cli/src/assets.ts";
import {
  loadProjectPass1Cache,
  saveProjectPass1Cache,
  updateProjectPageInCache,
} from "../cli/src/cache.ts";
import {
  buildProjectShadow,
  inspectQuartoProject,
  runQuartoProjectPageResync,
  runQuartoProjectPass1,
  sidecarFilenameForSource,
  stageQuartoProject,
} from "../cli/src/quarto.ts";

function createFakeQuartoBin(dir: string): string {
  const binPath = join(dir, "fake-quarto.ts");
  const script = `#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const args = process.argv.slice(2);
if (args[0] !== "render") {
  process.exit(1);
}
const target = resolve(args[1]);
const profileIdx = args.indexOf("--profile");
const profile = profileIdx !== -1 ? args[profileIdx + 1] : null;
const cwd = process.cwd();
const profileText = readFileSync(join(cwd, \`_quarto-\${profile}.yml\`), "utf8");
const outDirMatch = profileText.match(/output-dir:\\s*["']?([^\\n"']+)["']?/);
const sidecarMatch = profileText.match(/prozen-sidecar-dir:\\s*["']?([^\\n"']+)["']?/);
const outDir = resolve(cwd, (outDirMatch?.[1] ?? "_prozen_out").trim());
const sidecarDir = (sidecarMatch?.[1] ?? "").trim();
mkdirSync(outDir, { recursive: true });
mkdirSync(sidecarDir, { recursive: true });
mkdirSync(join(outDir, "site_libs"), { recursive: true });
writeFileSync(join(outDir, "site_libs", "quarto.js"), "// quarto stub\\n", "utf8");

function renderOne(qmdAbs: string) {
  const rel = relative(cwd, qmdAbs).replace(/\\\\/g, "/");
  const route = rel.replace(/\\.qmd$/i, ".html");
  const raw = readFileSync(qmdAbs, "utf8");
  const htmlDest = join(outDir, route);
  mkdirSync(dirname(htmlDest), { recursive: true });
  writeFileSync(
    htmlDest,
    \`<!doctype html><html><head><script src="\${route.includes("/") ? "../" : ""}site_libs/quarto.js"></script></head><body><main>\${raw}</main></body></html>\`,
    "utf8",
  );
  const safe = rel.replace(/^\\/+/, "").replace(/[/:\\\\]/g, "__");
  writeFileSync(
    join(sidecarDir, \`\${safe}.json\`),
    JSON.stringify({ sections: [{ id: "sec-" + route.replace(/[^a-z0-9]/gi, "-"), title: route, level: 1, file: rel }], equations: [] }),
    "utf8",
  );
}

if (target.endsWith(".qmd")) {
  renderOne(target);
} else {
  const baseText = readFileSync(join(cwd, "_quarto.yml"), "utf8");
  const chapters = Array.from(baseText.matchAll(/^\\s*-\\s+([^\\s#]+\\.qmd)/gm)).map((m) => m[1]!);
  for (const ch of chapters) {
    renderOne(resolve(cwd, ch));
  }
}
`;
  writeFileSync(binPath, script, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

describe("Phase 1.2: Staged Pass-1 project render, Lua per-page sidecars, and site cache", () => {
  test("stageQuartoProject symlinks non-page assets, writes instrumented .qmd files, and never mutates real repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-stage-test-"));
    try {
      mkdirSync(join(dir, "chapters"), { recursive: true });
      mkdirSync(join(dir, "_extensions", "my-ext"), { recursive: true });
      mkdirSync(join(dir, "_freeze", "chapters", "01-intro"), { recursive: true });
      mkdirSync(join(dir, "images"), { recursive: true });
      mkdirSync(join(dir, ".quarto", "project-cache"), { recursive: true });

      writeFileSync(
        join(dir, "_quarto.yml"),
        "project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n    - chapters/01-intro.qmd\n",
      );
      writeFileSync(join(dir, ".quarto", "project-cache", "deno-kv-file"), "STALE_KV");
      writeFileSync(
        join(dir, "_freeze", "chapters", "01-intro", "execute-results.json"),
        '{"orig":true}',
      );
      writeFileSync(join(dir, "_extensions", "my-ext", "ext.yml"), "title: Ext\n");
      writeFileSync(join(dir, "images", "logo.png"), "PNGDATA");
      writeFileSync(join(dir, "index.qmd"), "# Preface\n\nHello.\n");
      writeFileSync(
        join(dir, "chapters", "01-intro.qmd"),
        "# Intro\n\n```{python}\nprint(1)\n```\n",
      );

      const info = inspectQuartoProject(dir, { skipQuartoCli: true })!;
      const shadow = buildProjectShadow(info);
      const staged = stageQuartoProject(shadow, { luaFilterContent: LUA_FILTER_SOURCE });

      try {
        // Real repo files remain untouched
        expect(readFileSync(join(dir, "chapters", "01-intro.qmd"), "utf8")).not.toContain(
          MARKERS.regionStartPrefix,
        );
        expect(existsSync(join(dir, "_quarto-prozen.yml"))).toBe(false);

        // Staged repo has instrumented .qmd files at exact relative paths
        const stagedCh1 = readFileSync(join(staged.stageDir, "chapters", "01-intro.qmd"), "utf8");
        expect(stagedCh1).toContain(`${MARKERS.regionStartPrefix} file="chapters/01-intro.qmd"`);
        expect(stagedCh1).toContain(MARKERS.cellStartPrefix);

        // Heavy non-page directories are symlinked, while .quarto cache is NEVER symlinked
        // and _freeze is copied (never symlinked) so Quarto freeze writes stay isolated
        expect(lstatSync(join(staged.stageDir, "_extensions")).isSymbolicLink()).toBe(true);
        expect(lstatSync(join(staged.stageDir, "images")).isSymbolicLink()).toBe(true);
        expect(existsSync(join(staged.stageDir, ".quarto"))).toBe(false);
        expect(lstatSync(join(staged.stageDir, "_freeze")).isSymbolicLink()).toBe(false);
        expect(lstatSync(join(staged.stageDir, "_freeze")).isDirectory()).toBe(true);
        writeFileSync(
          join(staged.stageDir, "_freeze", "chapters", "01-intro", "execute-results.json"),
          '{"polluted":true}',
        );
        expect(
          readFileSync(join(dir, "_freeze", "chapters", "01-intro", "execute-results.json"), "utf8"),
        ).toBe('{"orig":true}');

        // Profile overlay configures _prozen_out, sidecar-dir, stage-root, and filter
        const profileText = readFileSync(join(staged.stageDir, "_quarto-prozen.yml"), "utf8");
        expect(profileText).toContain("output-dir: _prozen_out");
        expect(profileText).toContain(`prozen-sidecar-dir: ${staged.sidecarDir}`);
        expect(profileText).toContain(`prozen-stage-root: ${staged.stageDir}`);
        expect(profileText).toContain("embed-resources: false");
        expect(LUA_FILTER_SOURCE).toContain("prozen-sidecar-dir");
        expect(sidecarFilenameForSource("chapters/01-intro.qmd")).toBe("chapters__01-intro.qmd.json");
      } finally {
        staged.cleanup();
      }
      expect(existsSync(staged.stageDir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("project Pass-1 cache saves, reloads, and incrementally updates a single page", () => {
    const prevCacheEnv = process.env.PROZEN_CACHE_DIR;
    const tmpRoot = mkdtempSync(join(tmpdir(), "prozen-proj-cache-"));
    const cacheBase = join(tmpRoot, "cache");
    const projectDir = join(tmpRoot, "book");
    const siteSrc = join(tmpRoot, "rendered");

    try {
      process.env.PROZEN_CACHE_DIR = cacheBase;
      mkdirSync(join(projectDir), { recursive: true });
      mkdirSync(join(siteSrc, "chapters"), { recursive: true });
      mkdirSync(join(siteSrc, "site_libs"), { recursive: true });

      writeFileSync(join(siteSrc, "index.html"), "<html><body>Preface v1</body></html>");
      writeFileSync(join(siteSrc, "chapters", "01.html"), "<html><body>Ch1 v1</body></html>");
      writeFileSync(join(siteSrc, "site_libs", "quarto.js"), "// libs");

      const saved = saveProjectPass1Cache(projectDir, {
        projectType: "book",
        outputDirRel: "_book",
        siteSrcDir: siteSrc,
        pageOrder: ["index.html", "chapters/01.html"],
        sidecars: {
          "index.html": { sections: [{ id: "preface", title: "Preface", level: 1 }], equations: [] },
          "chapters/01.html": { sections: [{ id: "ch1", title: "Ch 1", level: 1 }], equations: [] },
        },
      });
      expect(existsSync(join(saved.siteDir, "site_libs", "quarto.js"))).toBe(true);

      const loaded = loadProjectPass1Cache(projectDir, ["index.html", "chapters/01.html"]);
      expect(loaded).not.toBeNull();
      expect(loaded!.pagesHtml["index.html"]).toContain("Preface v1");
      expect(loaded!.pagesHtml["chapters/01.html"]).toContain("Ch1 v1");
      expect(loaded!.sidecars["chapters/01.html"]?.sections[0]?.id).toBe("ch1");

      // Missing expected page invalidates cache load
      expect(loadProjectPass1Cache(projectDir, ["index.html", "chapters/02.html"])).toBeNull();

      // Incremental single-page cache update preserves sibling pages
      const updated = updateProjectPageInCache(projectDir, {
        route: "chapters/01.html",
        htmlContent: "<html><body>Ch1 v2</body></html>",
        sidecar: { sections: [{ id: "ch1-v2", title: "Ch 1 Revised", level: 1 }], equations: [] },
      });
      expect(updated).not.toBeNull();

      const reloaded = loadProjectPass1Cache(projectDir, ["index.html", "chapters/01.html"]);
      expect(reloaded!.pagesHtml["index.html"]).toContain("Preface v1");
      expect(reloaded!.pagesHtml["chapters/01.html"]).toContain("Ch1 v2");
      expect(reloaded!.sidecars["chapters/01.html"]?.sections[0]?.id).toBe("ch1-v2");
    } finally {
      if (prevCacheEnv === undefined) delete process.env.PROZEN_CACHE_DIR;
      else process.env.PROZEN_CACHE_DIR = prevCacheEnv;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("runQuartoProjectPass1 and runQuartoProjectPageResync execute staged render, cache hit, reuse-site, and single-page resync", async () => {
    const prevCacheEnv = process.env.PROZEN_CACHE_DIR;
    const tmpRoot = mkdtempSync(join(tmpdir(), "prozen-proj-pass1-"));
    const cacheBase = join(tmpRoot, "cache");
    const bookDir = join(tmpRoot, "my-book");

    try {
      process.env.PROZEN_CACHE_DIR = cacheBase;
      mkdirSync(join(bookDir, "chapters"), { recursive: true });
      writeFileSync(
        join(bookDir, "_quarto.yml"),
        "project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n    - chapters/01-intro.qmd\n",
      );
      writeFileSync(join(bookDir, "index.qmd"), "# Preface\n\nInitial preface.\n");
      writeFileSync(join(bookDir, "chapters", "01-intro.qmd"), "# Intro\n\nInitial intro.\n");

      const fakeQuarto = createFakeQuartoBin(tmpRoot);
      const project = inspectQuartoProject(bookDir, { skipQuartoCli: true })!;

      // 1. Fresh Pass 1 via fake quarto binary
      const pass1 = await runQuartoProjectPass1({
        project,
        luaFilterContent: LUA_FILTER_SOURCE,
        quartoBin: fakeQuarto,
        useCache: true,
      });
      expect(pass1.fromCache).toBe(false);
      expect(Object.keys(pass1.pagesHtml).sort()).toEqual(["chapters/01-intro.html", "index.html"]);
      expect(pass1.pagesHtml["chapters/01-intro.html"]).toContain("Initial intro.");
      expect(pass1.sidecars["chapters/01-intro.html"]?.sections[0]?.file).toBe("chapters/01-intro.qmd");
      expect(existsSync(join(pass1.siteDir, "site_libs", "quarto.js"))).toBe(true);

      // 2. Second launch hits persistent project cache without re-running quarto
      const cached = await runQuartoProjectPass1({
        project,
        luaFilterContent: LUA_FILTER_SOURCE,
        quartoBin: "/nonexistent/quarto",
        useCache: true,
      });
      expect(cached.fromCache).toBe(true);
      expect(cached.pagesHtml["index.html"]).toContain("Initial preface.");

      // 3. Incremental single-page resync updates only chapters/01-intro.html
      writeFileSync(join(bookDir, "chapters", "01-intro.qmd"), "# Intro\n\nUpdated intro prose.\n");
      const pageResync = await runQuartoProjectPageResync(project, "chapters/01-intro.html", {
        luaFilterContent: LUA_FILTER_SOURCE,
        siteDir: pass1.siteDir,
        useCache: true,
        quartoBin: fakeQuarto,
      });
      expect(pageResync.htmlContent).toContain("Updated intro prose.");

      const afterResync = await runQuartoProjectPass1({
        project,
        luaFilterContent: LUA_FILTER_SOURCE,
        quartoBin: "/nonexistent/quarto",
        useCache: true,
      });
      expect(afterResync.fromCache).toBe(true);
      expect(afterResync.pagesHtml["chapters/01-intro.html"]).toContain("Updated intro prose.");
      expect(afterResync.pagesHtml["index.html"]).toContain("Initial preface.");

      // 4. --reuse-site reads directly from an existing rendered directory
      const reused = await runQuartoProjectPass1({
        project,
        luaFilterContent: LUA_FILTER_SOURCE,
        reuseSiteDir: pass1.siteDir,
      });
      expect(reused.fromCache).toBe(false);
      expect(reused.pagesHtml["chapters/01-intro.html"]).toContain("Updated intro prose.");
    } finally {
      if (prevCacheEnv === undefined) delete process.env.PROZEN_CACHE_DIR;
      else process.env.PROZEN_CACHE_DIR = prevCacheEnv;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("multi-chapter book with executable Python/R cells and inline expressions preserves per-chapter cell IDs", () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-exec-book-"));
    try {
      mkdirSync(join(dir, "chapters"), { recursive: true });
      writeFileSync(
        join(dir, "_quarto.yml"),
        "project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n    - chapters/01-py.qmd\n    - chapters/02-r.qmd\n",
      );
      writeFileSync(join(dir, "index.qmd"), "# Preface\n\nOverview.\n");
      writeFileSync(
        join(dir, "chapters", "01-py.qmd"),
        [
          "# Python Chapter",
          "",
          "Value is `{python} 2 + 2`.",
          "",
          "```{python}",
          "#| label: fig-py",
          "print('plot')",
          "```",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "chapters", "02-r.qmd"),
        [
          "# R Chapter",
          "",
          "Count is `r nrow(mtcars)`.",
          "",
          "```{r}",
          "#| label: fig-r",
          "plot(mtcars)",
          "```",
        ].join("\n"),
      );

      const info = inspectQuartoProject(dir, { skipQuartoCli: true })!;
      const shadow = buildProjectShadow(info);

      const pyShadow = shadow.pages["chapters/01-py.html"]!.shadow;
      const rShadow = shadow.pages["chapters/02-r.html"]!.shadow;

      expect(Object.values(pyShadow.cells)).toHaveLength(1);
      expect(Object.values(pyShadow.cells)[0]!.file).toBe("chapters/01-py.qmd");
      expect(Object.values(pyShadow.cells)[0]!.lang).toBe("python");
      expect(Object.values(pyShadow.inlineSources)).toEqual(["2 + 2"]);
      expect(pyShadow.knitrInlineR).toBe(false);

      expect(Object.values(rShadow.cells)).toHaveLength(1);
      expect(Object.values(rShadow.cells)[0]!.file).toBe("chapters/02-r.qmd");
      expect(Object.values(rShadow.cells)[0]!.lang).toBe("r");
      expect(Object.values(rShadow.inlineSources)).toEqual(["nrow(mtcars)"]);
      expect(rShadow.knitrInlineR).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
