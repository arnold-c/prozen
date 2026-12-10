import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  findModifiedQmdFilesSince,
  loadPass1Cache,
  savePass1Cache,
} from "../cli/src/cache.ts";
import { runQuartoPass1 } from "../cli/src/quarto.ts";

const fixtureSrc = resolve(import.meta.dir, "../fixtures/basic-paper");

describe("Pass-1 persistent disk cache", () => {
  test("saves, reloads, prunes stale _files dirs, and detects offline .qmd modifications", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "prozen-cache-test-"));
    const prevCacheDir = process.env.PROZEN_CACHE_DIR;
    process.env.PROZEN_CACHE_DIR = join(workDir, "cache-root");

    try {
      const paperDir = join(workDir, "paper");
      cpSync(fixtureSrc, paperDir, { recursive: true });
      const rootQmd = join(paperDir, "paper.qmd");
      const introQmd = join(paperDir, "sections", "_intro.qmd");

      expect(loadPass1Cache(rootQmd)).toBeNull();

      // First save with an old _files directory
      const filesDir1 = join(paperDir, "prozen-shadow-paper-1_files");
      mkdirSync(filesDir1, { recursive: true });
      writeFileSync(join(filesDir1, "a.css"), "/* v1 */");

      const saved1 = savePass1Cache(rootQmd, {
        htmlContent: "<html><body>Pass 1 v1</body></html>",
        sidecar: { sections: [{ id: "sec-intro", title: "Intro", level: 2 }], equations: [] },
        shadowFilesDir: filesDir1,
      });

      expect(existsSync(filesDir1)).toBe(false);
      expect(existsSync(join(saved1.cacheDir, "prozen-shadow-paper-1_files", "a.css"))).toBe(true);

      const loaded1 = loadPass1Cache(rootQmd);
      expect(loaded1).not.toBeNull();
      expect(loaded1!.htmlContent).toContain("Pass 1 v1");
      expect(loaded1!.sidecar?.sections).toHaveLength(1);

      // runQuartoPass1 hits persistent cache without needing quarto binary!
      const fastPass1 = await runQuartoPass1({
        rootPath: rootQmd,
        luaFilterContent: "",
        quartoBin: "nonexistent-quarto-binary",
      });
      expect(fastPass1.fromCache).toBe(true);
      expect(fastPass1.htmlContent).toContain("Pass 1 v1");
      expect(fastPass1.cleanupPaths).toHaveLength(0);

      // Second save replaces old _files directory cleanly
      const filesDir2 = join(paperDir, "prozen-shadow-paper-2_files");
      mkdirSync(filesDir2, { recursive: true });
      writeFileSync(join(filesDir2, "b.css"), "/* v2 */");
      const saved2 = savePass1Cache(rootQmd, {
        htmlContent: "<html><body>Pass 1 v2</body></html>",
        sidecar: null,
        shadowFilesDir: filesDir2,
      });
      expect(existsSync(join(saved2.cacheDir, "prozen-shadow-paper-1_files"))).toBe(false);
      expect(existsSync(join(saved2.cacheDir, "prozen-shadow-paper-2_files", "b.css"))).toBe(true);

      // Simulate editing _intro.qmd after the cached render timestamp
      const futureTime = new Date(saved2.renderedAtMs + 5000);
      utimesSync(introQmd, futureTime, futureTime);
      const modified = findModifiedQmdFilesSince([rootQmd, introQmd], saved2.renderedAtMs);
      expect(modified).toHaveLength(1);
      expect(modified[0]!.absPath).toBe(introQmd);
    } finally {
      if (prevCacheDir === undefined) delete process.env.PROZEN_CACHE_DIR;
      else process.env.PROZEN_CACHE_DIR = prevCacheDir;
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
