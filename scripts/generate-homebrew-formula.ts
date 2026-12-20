#!/usr/bin/env bun
/**
 * Generate a Homebrew Formula (`Formula/prozen.rb`) for a Prozen GitHub Release.
 *
 * Usage:
 *   # From a local SHA256SUMS.txt (used in .github/workflows/release.yml):
 *   bun run scripts/generate-homebrew-formula.ts \
 *     --tag v0.1.0 \
 *     --checksums release-assets/SHA256SUMS.txt \
 *     --out release-assets/prozen.rb
 *
 *   # Or fetch SHA256SUMS.txt directly from GitHub Releases (e.g. to bootstrap arnold-c/homebrew-tap):
 *   bun run scripts/generate-homebrew-formula.ts \
 *     --tag v0.1.0 \
 *     --out /path/to/homebrew-tap/Formula/prozen.rb
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

export const DEFAULT_REPO = "arnold-c/prozen";
export const DEFAULT_HOMEPAGE = "https://prozen-docs.callumarnold.com";
export const DEFAULT_DESC =
  "Keystroke-level live prose previewer and collaboration tool for Quarto HTML";
export const DEFAULT_LICENSE = "MIT";

export const HOMEBREW_ARCHIVE_NAMES = {
  darwinArm64: "prozen-darwin-arm64.tar.gz",
  darwinX64: "prozen-darwin-x64.tar.gz",
  linuxArm64: "prozen-linux-arm64.tar.gz",
  linuxX64: "prozen-linux-x64.tar.gz",
} as const;

export interface HomebrewChecksums {
  darwinArm64: string;
  darwinX64: string;
  linuxArm64: string;
  linuxX64: string;
}

export interface HomebrewFormulaOptions {
  tag: string;
  checksums: HomebrewChecksums;
  repo?: string;
  homepage?: string;
  desc?: string;
  license?: string;
}

const SHA256_RE = /^[a-f0-9]{64}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function normalizeTagAndVersion(raw: string): { tag: string; version: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Release tag/version cannot be empty.");
  }
  const version = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  if (!VERSION_RE.test(version)) {
    throw new Error(
      `Invalid release version "${raw}". Expected semver such as "v0.1.0" or "0.1.0".`,
    );
  }
  return { tag: `v${version}`, version };
}

export function isPrereleaseVersion(raw: string): boolean {
  const { version } = normalizeTagAndVersion(raw);
  const withoutBuild = version.split("+")[0] ?? version;
  return withoutBuild.includes("-");
}

/**
 * Parse a `SHA256SUMS.txt` file produced by GNU `sha256sum` or BSD `shasum -a 256`.
 * Keys in the returned map are normalized to archive basenames.
 */
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Format: "<64-hex-chars><whitespace>[*]<filename>"
    const match = trimmed.match(/^([A-Fa-f0-9]{64})\s+\*?(.+)$/);
    if (!match) {
      throw new Error(`Invalid SHA256SUMS entry on line ${i + 1}: "${rawLine}"`);
    }

    const hash = match[1]!.toLowerCase();
    const rawName = match[2]!.trim().replace(/\\/g, "/");
    const name = basename(rawName);
    if (!name) {
      throw new Error(`Missing filename in SHA256SUMS entry on line ${i + 1}: "${rawLine}"`);
    }
    map.set(name, hash);
  }

  return map;
}

export function extractHomebrewChecksums(sums: Map<string, string>): HomebrewChecksums {
  const missing: string[] = [];
  const invalid: string[] = [];

  const lookup = (archiveName: string): string => {
    const hash = sums.get(archiveName);
    if (!hash) {
      missing.push(archiveName);
      return "";
    }
    const normalized = hash.toLowerCase();
    if (!SHA256_RE.test(normalized)) {
      invalid.push(`${archiveName} (${hash})`);
      return "";
    }
    return normalized;
  };

  const result: HomebrewChecksums = {
    darwinArm64: lookup(HOMEBREW_ARCHIVE_NAMES.darwinArm64),
    darwinX64: lookup(HOMEBREW_ARCHIVE_NAMES.darwinX64),
    linuxArm64: lookup(HOMEBREW_ARCHIVE_NAMES.linuxArm64),
    linuxX64: lookup(HOMEBREW_ARCHIVE_NAMES.linuxX64),
  };

  if (missing.length > 0 || invalid.length > 0) {
    const details: string[] = [];
    if (missing.length > 0) details.push(`missing: ${missing.join(", ")}`);
    if (invalid.length > 0) details.push(`invalid sha256: ${invalid.join(", ")}`);
    throw new Error(`Cannot generate Homebrew formula (${details.join("; ")}).`);
  }

  return result;
}

function assertRubyStringSafe(value: string, label: string): void {
  if (/[\r\n"\\#]/.test(value)) {
    throw new Error(`Invalid ${label}: contains characters unsafe for a Ruby string literal.`);
  }
}

export function renderHomebrewFormula(options: HomebrewFormulaOptions): string {
  const { tag, version } = normalizeTagAndVersion(options.tag);
  const repo = (options.repo ?? DEFAULT_REPO).trim();
  const homepage = (options.homepage ?? DEFAULT_HOMEPAGE).trim();
  const desc = (options.desc ?? DEFAULT_DESC).trim();
  const license = (options.license ?? DEFAULT_LICENSE).trim();

  if (!REPO_RE.test(repo)) {
    throw new Error(`Invalid GitHub repository "${repo}". Expected "owner/repo".`);
  }
  if (!/^https?:\/\/\S+$/.test(homepage)) {
    throw new Error(`Invalid homepage URL "${homepage}".`);
  }
  if (!desc || desc.length > 80) {
    throw new Error(`Homebrew desc must be 1..80 characters (got ${desc.length}).`);
  }
  assertRubyStringSafe(homepage, "homepage");
  assertRubyStringSafe(desc, "desc");
  assertRubyStringSafe(license, "license");

  for (const [key, hash] of Object.entries(options.checksums)) {
    if (!SHA256_RE.test(hash)) {
      throw new Error(`Invalid SHA-256 for ${key}: "${hash}"`);
    }
  }

  const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;

  return `class Prozen < Formula
  desc "${desc}"
  homepage "${homepage}"
  version "${version}"
  license "${license}"

  livecheck do
    url :stable
    strategy :github_latest
  end

  on_macos do
    on_arm do
      url "${baseUrl}/${HOMEBREW_ARCHIVE_NAMES.darwinArm64}"
      sha256 "${options.checksums.darwinArm64}"
    end

    on_intel do
      url "${baseUrl}/${HOMEBREW_ARCHIVE_NAMES.darwinX64}"
      sha256 "${options.checksums.darwinX64}"
    end
  end

  on_linux do
    on_arm do
      url "${baseUrl}/${HOMEBREW_ARCHIVE_NAMES.linuxArm64}"
      sha256 "${options.checksums.linuxArm64}"
    end

    on_intel do
      url "${baseUrl}/${HOMEBREW_ARCHIVE_NAMES.linuxX64}"
      sha256 "${options.checksums.linuxX64}"
    end
  end

  def install
    bin.install "prozen"
    generate_completions_from_executable(bin/"prozen", "completion")
  end

  def caveats
    <<~EOS
      Prozen requires Quarto on PATH for Pass-1 renders and re-syncs.
      Install Quarto on macOS with:
        brew install --cask quarto
      Or download from https://quarto.org/docs/get-started/
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/prozen --version")
    assert_match "Usage:", shell_output("#{bin}/prozen --help")
  end
end
`;
}

export interface CliOptions {
  tag?: string;
  checksumsPath?: string;
  outPath?: string;
  repo: string;
  homepage: string;
  help: boolean;
}

export function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    repo: DEFAULT_REPO,
    homepage: DEFAULT_HOMEPAGE,
    help: false,
  };

  const requireValue = (flag: string, idx: number): string => {
    const val = argv[idx];
    if (!val || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--tag" || arg === "--version") {
      opts.tag = requireValue(arg, ++i);
    } else if (arg === "--checksums") {
      opts.checksumsPath = requireValue(arg, ++i);
    } else if (arg === "--out" || arg === "-o") {
      opts.outPath = requireValue(arg, ++i);
    } else if (arg === "--repo") {
      opts.repo = requireValue(arg, ++i);
    } else if (arg === "--homepage") {
      opts.homepage = requireValue(arg, ++i);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return opts;
}

const USAGE = `Generate Formula/prozen.rb for Homebrew (arnold-c/homebrew-tap).

Usage:
  bun run scripts/generate-homebrew-formula.ts --tag <vX.Y.Z> [options]

Options:
  --tag, --version <tag>  Release tag or semver (e.g. v0.1.0 or 0.1.0) [required]
  --checksums <path>      Path to SHA256SUMS.txt (default: fetch from GitHub Releases)
  --out, -o <path>        Write formula to file instead of stdout
  --repo <owner/repo>     GitHub repo hosting releases (default: ${DEFAULT_REPO})
  --homepage <url>        Formula homepage URL (default: ${DEFAULT_HOMEPAGE})
  -h, --help              Show this help message
`;

async function fetchReleaseChecksums(repo: string, tag: string): Promise<string> {
  const url = `https://github.com/${repo}/releases/download/${tag}/SHA256SUMS.txt`;
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(
      `Failed to fetch ${url} (HTTP ${response.status} ${response.statusText}). Pass --checksums <path> for local files.`,
    );
  }
  return await response.text();
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!opts.tag) {
    throw new Error("Missing required --tag <vX.Y.Z> option. Run with --help for usage.");
  }

  const { tag } = normalizeTagAndVersion(opts.tag);
  const checksumsContent = opts.checksumsPath
    ? readFileSync(opts.checksumsPath, "utf8")
    : await fetchReleaseChecksums(opts.repo, tag);

  const sums = parseSha256Sums(checksumsContent);
  const checksums = extractHomebrewChecksums(sums);
  const formula = renderHomebrewFormula({
    tag,
    checksums,
    repo: opts.repo,
    homepage: opts.homepage,
  });

  if (opts.outPath) {
    mkdirSync(dirname(opts.outPath), { recursive: true });
    writeFileSync(opts.outPath, formula, "utf8");
    process.stderr.write(`Wrote Homebrew formula for ${tag} -> ${opts.outPath}\n`);
  } else {
    process.stdout.write(formula);
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    process.exit(1);
  });
}
