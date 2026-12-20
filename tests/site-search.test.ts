import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildSearchIndex } from "../site/src/lib/search-index";
import { highlightMatches, searchDocs, tokenizeQuery } from "../site/src/lib/search-engine";
import { CLI_COMMANDS, CLI_ENV_VARS } from "../site/src/data/cli-reference";

const sitePagesDir = resolve(import.meta.dir, "..", "site", "src", "pages");

describe("website docs search index", () => {
  const index = buildSearchIndex(sitePagesDir);

  test("indexes all major documentation routes and CLI data", () => {
    expect(index.length).toBeGreaterThan(200);

    const urls = new Set(index.map((e) => e.url));
    expect(urls.has("/#overview")).toBe(true);
    expect(urls.has("/#how-it-works")).toBe(true);
    expect(urls.has("/#projects")).toBe(true);
    expect(urls.has("/demo/")).toBe(true);
    expect(urls.has("/install/")).toBe(true);
    expect(urls.has("/install/#homebrew")).toBe(true);
    expect(urls.has("/install/#shell-completion")).toBe(true);
    expect(urls.has("/install/#neovim")).toBe(true);
    expect(urls.has("/relay/")).toBe(true);
    expect(urls.has("/relay/#cloudflare")).toBe(true);
    expect(urls.has("/relay/cloudflare/")).toBe(true);
    expect(urls.has("/relay/cloudflare/#step-zt-token")).toBe(true);
    expect(urls.has("/relay/cloudflare/#troubleshooting")).toBe(true);
    expect(urls.has("/cli/")).toBe(true);

    // Every CLI command and env var should be represented
    for (const cmd of CLI_COMMANDS) {
      expect(index.some((e) => e.category === "Command" && e.url === `/cli/#${cmd.id}`)).toBe(true);
    }
    for (const envVar of CLI_ENV_VARS) {
      expect(index.some((e) => e.category === "Env" && e.title === envVar.name)).toBe(true);
    }
  });

  test("has unique IDs, clean text without HTML/JSX leakage, and valid anchors", () => {
    const ids = new Set<string>();
    const pageSources = new Map<string, string>([
      ["/", readFileSync(resolve(sitePagesDir, "index.astro"), "utf8")],
      ["/demo/", readFileSync(resolve(sitePagesDir, "demo.astro"), "utf8")],
      ["/install/", readFileSync(resolve(sitePagesDir, "install.astro"), "utf8")],
      ["/relay/", readFileSync(resolve(sitePagesDir, "relay.astro"), "utf8")],
      ["/relay/cloudflare/", readFileSync(resolve(sitePagesDir, "relay/cloudflare.astro"), "utf8")],
    ]);

    for (const entry of index) {
      expect(ids.has(entry.id)).toBe(false);
      ids.add(entry.id);
      expect(entry.title.length).toBeGreaterThan(0);
      expect(entry.section.length).toBeGreaterThan(0);
      expect(entry.excerpt.length).toBeGreaterThan(0);
      expect(entry.body.length).toBeGreaterThan(0);
      expect(entry.url.startsWith("/")).toBe(true);

      // No unescaped HTML entities or Astro component tags in display fields
      expect(entry.title).not.toMatch(/&(amp|lt|gt|quot);/);
      expect(entry.excerpt).not.toMatch(/&(amp|lt|gt|quot);/);
      expect(entry.excerpt).not.toContain("<CopyCommand");
      expect(entry.excerpt).not.toContain("<section");

      // Verify static page anchors exist in source
      const [pathPart, hashPart] = entry.url.split("#");
      if (hashPart && pathPart && pageSources.has(pathPart)) {
        const src = pageSources.get(pathPart)!;
        expect(src.includes(`id="${hashPart}"`)).toBe(true);
      }
    }
  });
});

describe("website docs search engine", () => {
  const index = buildSearchIndex(sitePagesDir);

  test("ranks guides, commands, flags, env vars, and editor entries accurately", () => {
    const cfHits = searchDocs(index, "cloudflare");
    expect(cfHits[0]?.entry.url).toBe("/relay/cloudflare/");

    const tokenHits = searchDocs(index, "service token");
    expect(tokenHits[0]?.entry.url).toBe("/relay/cloudflare/#step-zt-token");

    const pullHits = searchDocs(index, "prozen pull");
    expect(pullHits[0]?.entry.title).toBe("prozen pull");
    expect(pullHits[0]?.entry.url).toBe("/cli/#pull");

    const grantHits = searchDocs(index, "--grant");
    expect(grantHits.length).toBeGreaterThanOrEqual(3);
    expect(grantHits.slice(0, 3).every((h) => h.entry.title.includes("--grant"))).toBe(true);

    const envHits = searchDocs(index, "PROZEN_RELAY_URL");
    expect(envHits[0]?.entry.category).toBe("Env");
    expect(envHits[0]?.entry.title).toBe("PROZEN_RELAY_URL");

    const nvimHits = searchDocs(index, "neovim");
    expect(nvimHits[0]?.entry.url).toBe("/install/#neovim");

    const brewHits = searchDocs(index, "homebrew");
    expect(brewHits.some((h) => h.entry.url === "/install/#homebrew")).toBe(true);

    const katexHits = searchDocs(index, "katex");
    expect(katexHits[0]?.entry.category).toBe("Editor");

    const errHits = searchDocs(index, "401 audience");
    expect(errHits[0]?.entry.url).toBe("/relay/cloudflare/#troubleshooting");

    const projectHits = searchDocs(index, "quarto book website");
    expect(projectHits.some((h) => h.entry.url === "/#projects")).toBe(true);

    const reuseSiteHits = searchDocs(index, "--reuse-site");
    expect(reuseSiteHits[0]?.entry.title).toContain("--reuse-site");
  });

  test("respects category filters and limit", () => {
    const onlyGuides = searchDocs(index, "relay", { category: "Guide", limit: 5 });
    expect(onlyGuides.length).toBeGreaterThan(0);
    expect(onlyGuides.length).toBeLessThanOrEqual(5);
    expect(onlyGuides.every((h) => h.entry.category === "Guide")).toBe(true);

    const onlyCommands = searchDocs(index, "relay", { category: "Command" });
    expect(onlyCommands.length).toBeGreaterThan(0);
    expect(onlyCommands.every((h) => h.entry.category === "Command")).toBe(true);
  });

  test("supports gentle fuzzy fallback when exact substring matching finds nothing", () => {
    const fuzzyHits = searchDocs(index, "wrngler");
    expect(fuzzyHits.length).toBeGreaterThan(0);
    expect(fuzzyHits.some((h) => h.entry.title.toLowerCase().includes("wrangler"))).toBe(true);
  });

  test("escapes HTML and highlights matched terms safely", () => {
    expect(tokenizeQuery("  --grant   Cloudflare ")).toEqual(["--grant", "cloudflare"]);

    const highlighted = highlightMatches("Use <script> & --grant rules", "--grant");
    expect(highlighted).toBe("Use &lt;script&gt; &amp; <mark>--grant</mark> rules");
  });
});
