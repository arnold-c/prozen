import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  SUPPORTED_SHELLS,
  completeCommandLine,
  formatCompletionOutput,
  generateCompletionScript,
  runCompleteCommand,
} from "../cli/src/completion.ts";

const MAIN_TS = resolve(import.meta.dir, "..", "cli", "src", "main.ts");

const tempDirs: string[] = [];

function makeTempConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "prozen-completion-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function runCli(args: string[], extraEnv: Record<string, string> = {}): {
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

describe("CLI shell autocomplete", () => {
  test("completes top-level subcommands alongside .qmd file directive", () => {
    const root = completeCommandLine([""]);
    const values = root.candidates.map((c) => c.value);
    expect(values).toContain("publish");
    expect(values).toContain("update");
    expect(values).toContain("pull");
    expect(values).toContain("relay");
    expect(values).toContain("completion");
    expect(values).toContain("help");
    expect(root.directive).toBe("qmd");

    const filtered = completeCommandLine(["pu"]);
    expect(filtered.candidates.map((c) => c.value)).toEqual(["publish", "pull"]);
    expect(filtered.directive).toBe("qmd");
  });

  test("completes flags scoped to each command and omits used non-repeatable flags", () => {
    const previewFlags = completeCommandLine(["paper.qmd", "--"]).candidates.map((c) => c.value);
    expect(previewFlags).toContain("--port");
    expect(previewFlags).toContain("--render");
    expect(previewFlags).toContain("--cache-loc");
    expect(previewFlags).toContain("--project");
    expect(previewFlags).toContain("--single");
    expect(previewFlags).toContain("--reuse-site");
    expect(previewFlags).not.toContain("--editors");
    expect(previewFlags).not.toContain("--skip-bucket");

    // --reuse-site completes directories on preview, publish, and update
    expect(completeCommandLine(["my-book", "--reuse-site", ""]).directive).toBe("dir");
    expect(completeCommandLine(["publish", "my-book", "--reuse-site", ""]).directive).toBe("dir");
    expect(completeCommandLine(["update", "my-book", "--reuse-site", ""]).directive).toBe("dir");

    // Non-repeatable flag already used should not repeat
    const afterRender = completeCommandLine(["paper.qmd", "--render", "--"]).candidates.map((c) => c.value);
    expect(afterRender).not.toContain("--render");
    expect(afterRender).toContain("--port");

    // Repeatable flags (--grant, --header) remain available
    const afterGrant = completeCommandLine([
      "publish",
      "paper.qmd",
      "--grant",
      "alice@uni.edu:resolve",
      "--",
    ]).candidates.map((c) => c.value);
    expect(afterGrant).toContain("--grant");
    expect(afterGrant).toContain("--header");
    expect(afterGrant).not.toContain("--overwrite");
  });

  test("completes nested relay subcommands and provider-specific options", () => {
    const relaySubs = completeCommandLine(["relay", ""]).candidates.map((c) => c.value);
    expect(relaySubs).toEqual(
      expect.arrayContaining(["config", "secrets", "status", "serve", "deploy", "reset", "destroy", "export"]),
    );

    const exportProviders = completeCommandLine(["relay", "export", ""]).candidates.map((c) => c.value);
    expect(exportProviders).toEqual(["cloudflare", "docker"]);

    const dockerFlags = completeCommandLine(["relay", "export", "docker", "--"]).candidates.map((c) => c.value);
    expect(dockerFlags).toContain("--port");
    expect(dockerFlags).toContain("--out-dir");
    expect(dockerFlags).toContain("--domain");
    expect(dockerFlags).not.toContain("--cf-aud");

    const cfFlags = completeCommandLine(["relay", "export", "cloudflare", "--"]).candidates.map((c) => c.value);
    expect(cfFlags).toContain("--cf-aud");
    expect(cfFlags).toContain("--no-workers-dev");
    expect(cfFlags).not.toContain("--port");

    const secretsActions = completeCommandLine(["relay", "secrets", ""]).candidates.map((c) => c.value);
    expect(secretsActions).toEqual(["status", "init", "migrate"]);

    const secretsBackends = completeCommandLine(["relay", "secrets", "migrate", ""]).candidates.map((c) => c.value);
    expect(secretsBackends).toEqual(["env-file", "age", "pass-cli", "exec", "env", "json"]);

    const secretsFlags = completeCommandLine(["relay", "secrets", "migrate", "age", "--"]).candidates.map(
      (c) => c.value,
    );
    expect(secretsFlags).toContain("--recipient");
    expect(secretsFlags).toContain("--identity");
    expect(secretsFlags).toContain("--passphrase");
  });

  test("completes enum values, inline --flag=val, optional --reuse-html, and path directives", () => {
    const cacheLoc = completeCommandLine(["paper.qmd", "--cache-loc", ""]);
    expect(cacheLoc.candidates.map((c) => c.value)).toEqual(["tmp", "adjacent"]);
    expect(cacheLoc.directive).toBe("none");

    const inlineEnum = completeCommandLine(["paper.qmd", "--cache-loc=a"]);
    expect(inlineEnum.candidates.map((c) => c.value)).toEqual(["--cache-loc=adjacent"]);

    const commenterLevel = completeCommandLine(["publish", "paper.qmd", "--commenter-level", ""]);
    expect(commenterLevel.candidates.map((c) => c.value)).toEqual(["own", "resolve", "moderate", "none"]);

    const secretsMode = completeCommandLine(["relay", "deploy", "cloudflare", "--secrets-mode", "e"]);
    expect(secretsMode.candidates.map((c) => c.value)).toEqual(["env-file", "exec", "env"]);

    // Optional --reuse-html completes .html files when value is empty, or flags when `-` is typed
    expect(completeCommandLine(["paper.qmd", "--reuse-html", ""]).directive).toBe("html");
    const reuseThenFlag = completeCommandLine(["paper.qmd", "--reuse-html", "--"]);
    expect(reuseThenFlag.directive).toBe("none");
    expect(reuseThenFlag.candidates.map((c) => c.value)).toContain("--port");

    // Directory directives
    expect(completeCommandLine(["relay", "serve", "--data-dir", ""]).directive).toBe("dir");
    expect(completeCommandLine(["relay", "export", "docker", "-o", ""]).directive).toBe("dir");

    // After `--`, stop suggesting prozen flags and defer to file completion
    const passthrough = completeCommandLine(["paper.qmd", "--", "--"]);
    expect(passthrough.candidates).toEqual([]);
    expect(passthrough.directive).toBe("file");
  });

  test("completes dynamic session IDs from published.json alongside .qmd files", () => {
    const configDir = makeTempConfigDir();
    writeFileSync(
      join(configDir, "published.json"),
      JSON.stringify({
        version: 1,
        sessions: {
          "paper-abc12345": {
            sessionId: "paper-abc12345",
            rootFile: "/tmp/work/paper.qmd",
            title: "Main Draft",
            updatedAt: "2026-12-12T05:00:00Z",
          },
          "notes-def67890": {
            sessionId: "notes-def67890",
            rootFile: "/tmp/work/notes.qmd",
            updatedAt: "2026-12-11T05:00:00Z",
          },
        },
      }),
      "utf8",
    );

    const pullRes = completeCommandLine(["pull", ""], { configDir });
    expect(pullRes.directive).toBe("qmd");
    expect(pullRes.candidates.map((c) => c.value)).toEqual(["paper-abc12345", "notes-def67890"]);
    expect(pullRes.candidates[0]!.description).toContain("Main Draft");
    expect(pullRes.candidates[0]!.description).toContain("paper.qmd");

    const filteredPull = completeCommandLine(["pull", "paper-"], { configDir });
    expect(filteredPull.candidates.map((c) => c.value)).toEqual(["paper-abc12345"]);

    const updateSessionFlag = completeCommandLine(["update", "paper.qmd", "--session", ""], { configDir });
    expect(updateSessionFlag.directive).toBe("none");
    expect(updateSessionFlag.candidates.map((c) => c.value)).toEqual(["paper-abc12345", "notes-def67890"]);

    const resetSessionFlag = completeCommandLine(["relay", "reset", "--session", ""], { configDir });
    expect(resetSessionFlag.directive).toBe("qmd");
    expect(resetSessionFlag.candidates.map((c) => c.value)).toEqual(["paper-abc12345", "notes-def67890"]);
  });

  test("completes help topics and completion shell names", () => {
    const helpRoot = completeCommandLine(["help", ""]).candidates.map((c) => c.value);
    expect(helpRoot).toContain("publish");
    expect(helpRoot).toContain("relay");
    expect(helpRoot).toContain("completion");
    expect(helpRoot).not.toContain("help");

    const helpRelay = completeCommandLine(["help", "relay", ""]).candidates.map((c) => c.value);
    expect(helpRelay).toContain("deploy");
    expect(helpRelay).toContain("export");

    const helpExport = completeCommandLine(["help", "relay", "export", ""]).candidates.map((c) => c.value);
    expect(helpExport).toEqual(["cloudflare", "docker"]);

    const shells = completeCommandLine(["completion", ""]).candidates.map((c) => c.value);
    expect(shells).toEqual([...SUPPORTED_SHELLS]);
  });

  test("formats completion wire output and omits descriptions for bash", () => {
    const formatted = formatCompletionOutput({
      candidates: [{ value: "publish", description: "Publish\tdoc\nnow" }],
      directive: "qmd",
    });
    expect(formatted).toBe("publish\tPublish doc now\n:qmd");

    const bashOut = runCompleteCommand(["--shell", "bash", "--", "relay", "export", ""]);
    expect(bashOut).toBe("cloudflare\ndocker\n:none");

    const zshOut = runCompleteCommand(["--shell", "zsh", "--", "relay", "export", ""]);
    expect(zshOut).toContain("cloudflare\t");
    expect(zshOut).toContain("docker\t");
    expect(zshOut.endsWith(":none")).toBe(true);
  });

  test("generates valid completion scripts for all supported shells and routes CLI entrypoints", () => {
    for (const shell of SUPPORTED_SHELLS) {
      const script = generateCompletionScript(shell);
      expect(script.length).toBeGreaterThan(100);
      expect(script).toContain("__complete");
      expect(script).toContain(`--shell ${shell}`);
    }

    // Validate generated bash script syntax with `bash -n`
    const bashScript = generateCompletionScript("bash");
    const bashCheck = Bun.spawnSync(["bash", "-n"], {
      stdin: new TextEncoder().encode(bashScript),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(bashCheck.exitCode).toBe(0);

    // End-to-end CLI commands
    const zshCli = runCli(["completion", "zsh"]);
    expect(zshCli.exitCode).toBe(0);
    expect(zshCli.stdout).toContain("#compdef prozen");

    const helpCli = runCli(["completion", "--help"], { NO_COLOR: "1" });
    expect(helpCli.exitCode).toBe(0);
    expect(helpCli.stdout).toContain("prozen completion");
    expect(helpCli.stdout).toContain("powershell");

    const badShell = runCli(["completion", "tcsh"]);
    expect(badShell.exitCode).not.toBe(0);
    expect(badShell.stderr).toContain("Unsupported shell");

    const completeCli = runCli(["__complete", "--shell", "fish", "--", "relay", ""]);
    expect(completeCli.exitCode).toBe(0);
    expect(completeCli.stdout).toContain("deploy\t");
    expect(completeCli.stdout).toContain(":none");
  });

  test("__complete bypasses secret injector even when relay.json configures exec mode", () => {
    const fakeHome = makeTempConfigDir();
    const cfgDir = join(fakeHome, "prozen");
    Bun.spawnSync(["mkdir", "-p", cfgDir]);
    writeFileSync(
      join(cfgDir, "relay.json"),
      JSON.stringify({
        relayUrl: "https://example.invalid",
        secrets: {
          mode: "exec",
          command: ["nonexistent-secret-injector-binary-xyz", "--"],
        },
      }),
      "utf8",
    );

    const res = runCli(["__complete", "--shell", "zsh", "--", "pull", "--"], {
      XDG_CONFIG_HOME: fakeHome,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("--all-branches");
  });
});
