import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_DESC,
  HOMEBREW_ARCHIVE_NAMES,
  extractHomebrewChecksums,
  isPrereleaseVersion,
  main as runFormulaCli,
  normalizeTagAndVersion,
  parseCliArgs,
  parseSha256Sums,
  renderHomebrewFormula,
} from "../scripts/generate-homebrew-formula.ts";

const SAMPLE_SUMS = {
  darwinArm64: "a".repeat(64),
  darwinX64: "b".repeat(64),
  linuxArm64: "c".repeat(64),
  linuxX64: "d".repeat(64),
  windowsX64: "e".repeat(64),
  vsix: "f".repeat(64),
};

const SAMPLE_SHA256SUMS_TXT = [
  `${SAMPLE_SUMS.darwinArm64}  prozen-darwin-arm64.tar.gz`,
  `${SAMPLE_SUMS.darwinX64}  prozen-darwin-x64.tar.gz`,
  `${SAMPLE_SUMS.linuxArm64}  prozen-linux-arm64.tar.gz`,
  `${SAMPLE_SUMS.linuxX64}  prozen-linux-x64.tar.gz`,
  `${SAMPLE_SUMS.vsix}  prozen-vscode-0.1.0.vsix`,
  `${SAMPLE_SUMS.windowsX64}  prozen-windows-x64.zip`,
].join("\n");

describe("Homebrew formula generator", () => {
  test("normalizes tags and semver versions and detects prereleases", () => {
    expect(normalizeTagAndVersion("v0.1.0")).toEqual({ tag: "v0.1.0", version: "0.1.0" });
    expect(normalizeTagAndVersion("0.2.3")).toEqual({ tag: "v0.2.3", version: "0.2.3" });
    expect(normalizeTagAndVersion("v1.0.0-rc.1")).toEqual({
      tag: "v1.0.0-rc.1",
      version: "1.0.0-rc.1",
    });

    expect(isPrereleaseVersion("v0.1.0")).toBe(false);
    expect(isPrereleaseVersion("0.1.0+build.5")).toBe(false);
    expect(isPrereleaseVersion("v0.2.0-rc.1")).toBe(true);
    expect(isPrereleaseVersion("0.2.0-beta.1+meta")).toBe(true);

    expect(() => normalizeTagAndVersion("")).toThrow();
    expect(() => normalizeTagAndVersion("v0.1.0\" ; system('rm')")).toThrow();
    expect(() => normalizeTagAndVersion("latest")).toThrow();
  });

  test("parses GNU/BSD SHA256SUMS.txt formats and extracts all 4 Homebrew targets", () => {
    const mixedFormat = [
      "# Release checksums",
      "",
      `${SAMPLE_SUMS.darwinArm64.toUpperCase()}  ./prozen-darwin-arm64.tar.gz`,
      `${SAMPLE_SUMS.darwinX64} *release-assets/prozen-darwin-x64.tar.gz`,
      `${SAMPLE_SUMS.linuxArm64}  prozen-linux-arm64.tar.gz`,
      `${SAMPLE_SUMS.linuxX64}  prozen-linux-x64.tar.gz`,
      `${SAMPLE_SUMS.windowsX64}  prozen-windows-x64.zip`,
    ].join("\n");

    const parsed = parseSha256Sums(mixedFormat);
    const extracted = extractHomebrewChecksums(parsed);
    expect(extracted).toEqual({
      darwinArm64: SAMPLE_SUMS.darwinArm64,
      darwinX64: SAMPLE_SUMS.darwinX64,
      linuxArm64: SAMPLE_SUMS.linuxArm64,
      linuxX64: SAMPLE_SUMS.linuxX64,
    });
  });

  test("rejects malformed SHA256SUMS entries and missing platform archives", () => {
    expect(() => parseSha256Sums("not-a-valid-hash  prozen-darwin-arm64.tar.gz")).toThrow(
      /Invalid SHA256SUMS entry on line 1/,
    );

    const partial = parseSha256Sums(
      `${SAMPLE_SUMS.darwinArm64}  prozen-darwin-arm64.tar.gz\n`,
    );
    expect(() => extractHomebrewChecksums(partial)).toThrow(/prozen-darwin-x64\.tar\.gz/);
    expect(() => extractHomebrewChecksums(partial)).toThrow(/prozen-linux-arm64\.tar\.gz/);
    expect(() => extractHomebrewChecksums(partial)).toThrow(/prozen-linux-x64\.tar\.gz/);
  });

  test("renders a valid Homebrew Formula with all platforms, completions, caveats, and test block", () => {
    expect(DEFAULT_DESC.length).toBeLessThanOrEqual(80);
    expect(DEFAULT_DESC.endsWith(".")).toBe(false);

    const formula = renderHomebrewFormula({
      tag: "v0.1.0",
      checksums: {
        darwinArm64: SAMPLE_SUMS.darwinArm64,
        darwinX64: SAMPLE_SUMS.darwinX64,
        linuxArm64: SAMPLE_SUMS.linuxArm64,
        linuxX64: SAMPLE_SUMS.linuxX64,
      },
    });

    expect(formula).toContain("class Prozen < Formula\n");
    expect(formula).toContain(`desc "${DEFAULT_DESC}"`);
    expect(formula).toContain('homepage "https://prozen-docs.callumarnold.com"');
    expect(formula).toContain('version "0.1.0"');
    expect(formula).toContain('license "MIT"');
    expect(formula).toContain("strategy :github_latest");

    expect(formula).toContain(
      `url "https://github.com/arnold-c/prozen/releases/download/v0.1.0/${HOMEBREW_ARCHIVE_NAMES.darwinArm64}"`,
    );
    expect(formula).toContain(`sha256 "${SAMPLE_SUMS.darwinArm64}"`);
    expect(formula).toContain(
      `url "https://github.com/arnold-c/prozen/releases/download/v0.1.0/${HOMEBREW_ARCHIVE_NAMES.darwinX64}"`,
    );
    expect(formula).toContain(`sha256 "${SAMPLE_SUMS.darwinX64}"`);
    expect(formula).toContain(
      `url "https://github.com/arnold-c/prozen/releases/download/v0.1.0/${HOMEBREW_ARCHIVE_NAMES.linuxArm64}"`,
    );
    expect(formula).toContain(`sha256 "${SAMPLE_SUMS.linuxArm64}"`);
    expect(formula).toContain(
      `url "https://github.com/arnold-c/prozen/releases/download/v0.1.0/${HOMEBREW_ARCHIVE_NAMES.linuxX64}"`,
    );
    expect(formula).toContain(`sha256 "${SAMPLE_SUMS.linuxX64}"`);

    expect(formula).toContain('bin.install "prozen"');
    expect(formula).toContain('generate_completions_from_executable(bin/"prozen", "completion")');
    expect(formula).toContain("brew install --cask quarto");
    expect(formula).toContain('assert_match version.to_s, shell_output("#{bin}/prozen --version")');
    expect(formula).toContain('assert_match "Usage:", shell_output("#{bin}/prozen --help")');
    expect(formula.endsWith("\nend\n")).toBe(true);
  });

  test("validates repo, homepage, desc, and sha256 inputs against Ruby literal injection", () => {
    const validChecksums = {
      darwinArm64: SAMPLE_SUMS.darwinArm64,
      darwinX64: SAMPLE_SUMS.darwinX64,
      linuxArm64: SAMPLE_SUMS.linuxArm64,
      linuxX64: SAMPLE_SUMS.linuxX64,
    };

    expect(() =>
      renderHomebrewFormula({ tag: "v0.1.0", checksums: validChecksums, repo: "bad repo" }),
    ).toThrow(/Invalid GitHub repository/);
    expect(() =>
      renderHomebrewFormula({
        tag: "v0.1.0",
        checksums: validChecksums,
        desc: "x".repeat(81),
      }),
    ).toThrow(/1\.\.80 characters/);
    expect(() =>
      renderHomebrewFormula({
        tag: "v0.1.0",
        checksums: validChecksums,
        desc: 'Quote "injection"',
      }),
    ).toThrow(/unsafe for a Ruby string literal/);
    expect(() =>
      renderHomebrewFormula({
        tag: "v0.1.0",
        checksums: { ...validChecksums, darwinArm64: "short" },
      }),
    ).toThrow(/Invalid SHA-256/);
  });

  test("CLI writes generated formula from local SHA256SUMS.txt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-brew-test-"));
    try {
      const sumsPath = join(dir, "SHA256SUMS.txt");
      const outPath = join(dir, "Formula", "prozen.rb");
      writeFileSync(sumsPath, SAMPLE_SHA256SUMS_TXT, "utf8");

      await runFormulaCli([
        "--tag",
        "v0.2.0",
        "--repo",
        "arnold-c/prozen",
        "--checksums",
        sumsPath,
        "--out",
        outPath,
      ]);

      const rendered = readFileSync(outPath, "utf8");
      expect(rendered).toContain('version "0.2.0"');
      expect(rendered).toContain("/releases/download/v0.2.0/prozen-darwin-arm64.tar.gz");
      expect(rendered).toContain(`sha256 "${SAMPLE_SUMS.linuxX64}"`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI argument parser handles options and errors", () => {
    expect(parseCliArgs(["--tag", "v0.1.0", "--out", "prozen.rb"])).toMatchObject({
      tag: "v0.1.0",
      outPath: "prozen.rb",
      help: false,
    });
    expect(parseCliArgs(["--help"]).help).toBe(true);
    expect(() => parseCliArgs(["--unknown"])).toThrow(/Unknown option/);
    expect(() => parseCliArgs(["--tag"])).toThrow(/Missing value/);
  });

  test("release workflow builds all 4 Homebrew targets and publishes to arnold-c/homebrew-tap", () => {
    const workflowPath = resolve(import.meta.dir, "..", ".github", "workflows", "release.yml");
    const workflow = readFileSync(workflowPath, "utf8");

    for (const archive of Object.values(HOMEBREW_ARCHIVE_NAMES)) {
      const artifactStem = archive.replace(/\.tar\.gz$/, "");
      expect(workflow).toContain(`artifact: ${artifactStem}`);
    }
    expect(workflow).toContain("scripts/generate-homebrew-formula.ts");
    expect(workflow).toContain("release-assets/prozen.rb");
    expect(workflow).toContain("update-homebrew-tap:");
    expect(workflow).toContain("arnold-c/homebrew-tap");
    expect(workflow).toContain("HOMEBREW_TAP_TOKEN");
  });
});
