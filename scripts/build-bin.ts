#!/usr/bin/env bun
/**
 * Compile the standalone `dist/prozen` binary with a version derived from:
 *   1. `PROZEN_BUILD_VERSION` env var (if set explicitly, e.g. in CI releases)
 *   2. `git describe --tags --match "v[0-9]*" --long --dirty`
 *      - On exact clean tag `v0.1.2`        -> `0.1.2`
 *      - Ahead of `v0.1.2` by 2 commits     -> `0.1.2+dev.2.gf7b5fd5`
 *      - With uncommitted working-tree edits -> `0.1.2+dev.2.gf7b5fd5.dirty`
 *   3. Fallback to root `package.json` version (plus `+dev.g<sha>[.dirty]` if in git)
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const DESCRIBE_TAG_RE = /^v?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)-([0-9]+)-(g[0-9a-f]+)(-dirty)?$/;
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function formatGitDescribeVersion(describeOutput: string, fallbackVersion: string): string {
  const trimmed = describeOutput.trim();
  const match = trimmed.match(DESCRIBE_TAG_RE);
  if (!match) {
    return fallbackVersion;
  }

  const baseVersion = match[1]!;
  const commitsAhead = Number.parseInt(match[2]!, 10);
  const shortSha = match[3]!;
  const isDirty = Boolean(match[4]);

  if (commitsAhead === 0 && !isDirty) {
    return baseVersion;
  }

  const metaParts: string[] = ["dev"];
  if (commitsAhead > 0) {
    metaParts.push(String(commitsAhead));
  }
  metaParts.push(shortSha);
  if (isDirty) {
    metaParts.push("dirty");
  }
  return `${baseVersion}+${metaParts.join(".")}`;
}

export function resolveLocalBuildVersion(repoRoot: string): string {
  const explicit = process.env.PROZEN_BUILD_VERSION?.trim();
  if (explicit) {
    const normalized = explicit.startsWith("v") ? explicit.slice(1) : explicit;
    if (SEMVER_RE.test(normalized)) {
      return normalized;
    }
  }

  const rootPkg = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")) as {
    version: string;
  };
  const fallback = rootPkg.version;

  const describeProc = Bun.spawnSync(
    ["git", "describe", "--tags", "--match", "v[0-9]*", "--long", "--dirty"],
    { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
  );
  if (describeProc.exitCode === 0) {
    const stdout = describeProc.stdout.toString().trim();
    if (stdout) {
      return formatGitDescribeVersion(stdout, fallback);
    }
  }

  const shaProc = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (shaProc.exitCode === 0) {
    const sha = shaProc.stdout.toString().trim();
    if (/^[0-9a-f]+$/i.test(sha)) {
      const statusProc = Bun.spawnSync(["git", "status", "--porcelain"], {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      const dirty = statusProc.exitCode === 0 && statusProc.stdout.toString().trim().length > 0;
      return `${fallback}+dev.g${sha}${dirty ? ".dirty" : ""}`;
    }
  }

  return fallback;
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dir, "..");
  const version = resolveLocalBuildVersion(repoRoot);
  const extraArgs = process.argv.slice(2);
  const hasOutfile = extraArgs.some((arg) => arg === "--outfile" || arg.startsWith("--outfile="));
  const cmd = [
    process.execPath,
    "build",
    "cli/src/main.ts",
    "--compile",
    "--env=PROZEN_BUILD_*",
    ...(hasOutfile ? [] : ["--outfile", "dist/prozen"]),
    ...extraArgs,
  ];

  process.stdout.write(`Compiling prozen ${version}...\n`);
  const proc = Bun.spawnSync(cmd, {
    cwd: repoRoot,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      PROZEN_BUILD_VERSION: version,
    },
  });
  process.exit(proc.exitCode ?? 1);
}
