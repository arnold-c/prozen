import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { renderHelp, resolveHelpKey, shouldUseColor } from "../cli/src/help.ts";

const MAIN_TS = resolve(import.meta.dir, "..", "cli", "src", "main.ts");

function runCliHelp(args: string[], extraEnv: Record<string, string> = {}): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const proc = Bun.spawnSync(["bun", "run", MAIN_TS, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...extraEnv },
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

describe("CLI color-coded, nested per-subcommand --help", () => {
  test("shouldUseColor respects NO_COLOR and FORCE_COLOR", () => {
    expect(shouldUseColor({ NO_COLOR: "1", FORCE_COLOR: "1" })).toBe(false);
    expect(shouldUseColor({ FORCE_COLOR: "1" })).toBe(true);
    expect(shouldUseColor({ FORCE_COLOR: "0" })).toBe(false);
  });

  test("renderHelp emits ANSI colors when enabled and clean plain text when disabled", () => {
    const colored = renderHelp(["pull"], { color: true });
    const plain = renderHelp(["pull"], { color: false });

    expect(colored).toContain("\x1b[");
    expect(plain).not.toContain("\x1b[");
    expect(plain).toContain("prozen pull");
    expect(plain).toContain("--all-branches");
    expect(plain).toContain("--branch-prefix");
    // Scoped: should NOT dump unrelated preview or deploy options
    expect(plain).not.toContain("--cache-loc");
    expect(plain).not.toContain("--skip-bucket");
    expect(plain).not.toContain("--s3-endpoint");
  });

  test("every command and nested subcommand resolves to its own scoped help page", () => {
    const cases: Array<{ path: string[]; mustContain: string[]; mustNotContain: string[] }> = [
      {
        path: [],
        mustContain: ["prozen v0.1.0", "Preview Options:", "Remote Collaboration Commands:", "publish", "update", "restore", "relay"],
        mustNotContain: ["--s3-endpoint", "--skip-bucket", "--keep-bucket"],
      },
      {
        path: ["publish"],
        mustContain: ["prozen publish", "--editors", "--new", "--reuse-html"],
        mustNotContain: ["--update", "--overwrite", "--keep-bucket", "--s3-endpoint", "--branch-prefix"],
      },
      {
        path: ["update"],
        mustContain: ["prozen update", "--overwrite", "--branch", "--all-branches", "--reuse-html"],
        mustNotContain: ["--editors", "--new", "--keep-bucket", "--s3-endpoint", "--branch-prefix"],
      },
      {
        path: ["ls"],
        mustContain: ["prozen ls", "--json", "--local"],
        mustNotContain: ["--editors", "--skip-bucket"],
      },
      {
        path: ["list"],
        mustContain: ["prozen ls", "--json", "--local"],
        mustNotContain: ["--editors"],
      },
      {
        path: ["pull"],
        mustContain: ["prozen pull", "--all-branches", "--jj", "--git", "--dry-run"],
        mustNotContain: ["--editors", "--skip-bucket"],
      },
      {
        path: ["log"],
        mustContain: ["prozen log", "--json"],
        mustNotContain: ["--all-branches", "--skip-bucket"],
      },
      {
        path: ["revoke"],
        mustContain: ["prozen revoke", "prozen restore"],
        mustNotContain: ["--all-branches", "--editors"],
      },
      {
        path: ["restore"],
        mustContain: ["prozen restore", "--expires"],
        mustNotContain: ["--all-branches", "--editors"],
      },
      {
        path: ["relay"],
        mustContain: ["prozen relay", "config", "secrets", "status", "serve", "deploy", "reset", "destroy", "export"],
        mustNotContain: ["--quarto-bin", "--all-branches"],
      },
      {
        path: ["relay", "secrets"],
        mustContain: ["prozen relay secrets", "env-file", "age", "pass-cli", "--recipient", "--vault"],
        mustNotContain: ["--skip-bucket", "--s3-endpoint"],
      },
      {
        path: ["relay", "reset"],
        mustContain: ["prozen relay reset", "-y, --yes", "--session", "--keep-local"],
        mustNotContain: ["--keep-bucket", "--s3-endpoint"],
      },
      {
        path: ["relay", "purge"],
        mustContain: ["prozen relay reset", "-y, --yes"],
        mustNotContain: ["--keep-bucket"],
      },
      {
        path: ["relay", "config"],
        mustContain: ["prozen relay config", "--generate-token", "--clear", "--replace-headers"],
        mustNotContain: ["--s3-endpoint", "--skip-bucket"],
      },
      {
        path: ["relay", "status"],
        mustContain: ["prozen relay status", "--relay, --url"],
        mustNotContain: ["--generate-token", "--s3-endpoint"],
      },
      {
        path: ["relay", "serve"],
        mustContain: ["prozen relay serve", "--data-dir", "--s3-endpoint", "--oidc-issuer", "--trusted-email-header"],
        mustNotContain: ["--skip-bucket", "--keep-bucket"],
      },
      {
        path: ["relay", "deploy"],
        mustContain: ["prozen relay deploy", "--domain", "--no-workers-dev", "--cf-team-domain", "--skip-bucket"],
        mustNotContain: ["--keep-bucket", "--s3-endpoint"],
      },
      {
        path: ["relay", "deploy", "cloudflare"],
        mustContain: ["prozen relay deploy", "--cf-aud"],
        mustNotContain: ["--keep-bucket"],
      },
      {
        path: ["relay", "destroy"],
        mustContain: ["prozen relay destroy", "-y, --yes", "--keep-bucket", "--keep-config"],
        mustNotContain: ["--skip-bucket", "--s3-endpoint"],
      },
      {
        path: ["relay", "destroy", "cloudflare"],
        mustContain: ["prozen relay destroy", "--keep-bucket"],
        mustNotContain: ["--skip-bucket"],
      },
      {
        path: ["relay", "export"],
        mustContain: ["prozen relay export", "cloudflare", "docker"],
        mustNotContain: ["--skip-secret", "--s3-endpoint"],
      },
      {
        path: ["relay", "export", "cloudflare"],
        mustContain: ["prozen relay export cloudflare", "--cf-team-domain", "--no-workers-dev"],
        mustNotContain: ["Caddyfile", "--port"],
      },
      {
        path: ["relay", "export", "docker"],
        mustContain: ["prozen relay export docker", "Caddyfile", "-p, --port"],
        mustNotContain: ["--cf-team-domain", "--no-workers-dev"],
      },
    ];

    for (const c of cases) {
      expect(resolveHelpKey(c.path)).not.toBeNull();
      const out = renderHelp(c.path, { version: "0.1.0", color: false });
      for (const s of c.mustContain) expect(out).toContain(s);
      for (const s of c.mustNotContain) expect(out).not.toContain(s);
    }

    expect(() => renderHelp(["nonexistent-cmd"])).toThrow(/Unknown help topic/);
  });

  test("CLI entrypoint routes nested --help and `prozen help ...` cleanly", () => {
    const top = runCliHelp(["--help"], { FORCE_COLOR: "1", NO_COLOR: "" });
    expect(top.exitCode).toBe(0);
    expect(top.stdout).toContain("\x1b[");
    expect(top.stdout).toContain("Remote Collaboration Commands:");

    const pullHelp = runCliHelp(["pull", "--help"], { NO_COLOR: "1" });
    expect(pullHelp.exitCode).toBe(0);
    expect(pullHelp.stdout).not.toContain("\x1b[");
    expect(pullHelp.stdout).toContain("prozen pull");
    expect(pullHelp.stdout).toContain("--all-branches");
    expect(pullHelp.stdout).not.toContain("Preview Options:");

    const relayHelp = runCliHelp(["relay", "--help"], { NO_COLOR: "1" });
    expect(relayHelp.exitCode).toBe(0);
    expect(relayHelp.stdout).toContain("prozen relay");
    expect(relayHelp.stdout).toContain("destroy");

    const exportDockerHelp = runCliHelp(["relay", "export", "docker", "--help"], { NO_COLOR: "1" });
    expect(exportDockerHelp.exitCode).toBe(0);
    expect(exportDockerHelp.stdout).toContain("prozen relay export docker");
    expect(exportDockerHelp.stdout).toContain("Caddyfile");
    expect(exportDockerHelp.stdout).not.toContain("--cf-aud");

    const helpCmd = runCliHelp(["help", "relay", "destroy"], { NO_COLOR: "1" });
    expect(helpCmd.exitCode).toBe(0);
    expect(helpCmd.stdout).toContain("prozen relay destroy");
    expect(helpCmd.stdout).toContain("--keep-bucket");

    const accessHelp = runCliHelp(["access", "--help"], { NO_COLOR: "1" });
    expect(accessHelp.exitCode).toBe(0);
    expect(accessHelp.stdout).toContain("prozen access");
    expect(accessHelp.stdout).toContain("--commenter-all-branches");
    expect(accessHelp.stdout).toContain("--viewer-history");
    expect(accessHelp.stdout).toContain("--grant");

    const publishHelp = runCliHelp(["publish", "--help"], { NO_COLOR: "1" });
    expect(publishHelp.exitCode).toBe(0);
    expect(publishHelp.stdout).toContain("--commenter-all-branches");
    expect(publishHelp.stdout).toContain("--commenter-level");
    expect(publishHelp.stdout).toContain("--grant");
    expect(publishHelp.stdout).not.toContain("--update");

    const updateHelp = runCliHelp(["update", "--help"], { NO_COLOR: "1" });
    expect(updateHelp.exitCode).toBe(0);
    expect(updateHelp.stdout).toContain("prozen update");
    expect(updateHelp.stdout).toContain("--overwrite");
    expect(updateHelp.stdout).toContain("--all-branches");
    expect(updateHelp.stdout).not.toContain("--editors");

    const removedUpdateFlag = runCliHelp(["publish", "paper.qmd", "--update"], { NO_COLOR: "1" });
    expect(removedUpdateFlag.exitCode).not.toBe(0);
    expect(removedUpdateFlag.stderr).toContain("prozen update");

    const updateAccessFlag = runCliHelp(["update", "paper.qmd", "--editors", "a@uni.edu"], {
      NO_COLOR: "1",
    });
    expect(updateAccessFlag.exitCode).not.toBe(0);
    expect(updateAccessFlag.stderr).toContain("prozen access");
  });
});
