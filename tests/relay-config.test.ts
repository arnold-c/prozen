import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkRelayStatus,
  publishToRelay,
  pullFromRelay,
  revokeRelaySession,
} from "../cli/src/relay-client.ts";
import {
  clearRelayConfig,
  clearSecretsCache,
  generateRelayToken,
  getDefaultAgeSecretsPath,
  getDefaultPassCliEnvPath,
  getDefaultSecretsEnvPath,
  getRelayConfigPath,
  maskSecret,
  migrateRelaySecrets,
  parseDotEnv,
  parseHeaderSpec,
  readRelayConfig,
  resolveEffectiveRelayConnection,
  saveRelayConfig,
  type SecretCmdRunner,
} from "../cli/src/relay-config.ts";
import { BunRelayServer } from "../relay/src/bun-server.ts";

let activeRelay: BunRelayServer | null = null;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  activeRelay?.close();
  activeRelay = null;
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures
    }
  }
});

describe("Relay saved profile config, precedence, and health status", () => {
  test("saves relay.json with 0600 permissions and resolves precedence (CLI > env > saved)", () => {
    const cfgDir = makeTempDir("prozen-relay-cfg-");

    expect(readRelayConfig(cfgDir)).toBeNull();
    const tok = generateRelayToken();
    expect(tok.length).toBe(64);
    expect(maskSecret(tok)).toContain("…");
    expect(parseHeaderSpec("X-Proxy-Auth: secret-val")).toEqual(["X-Proxy-Auth", "secret-val"]);
    expect(() => parseHeaderSpec("malformed")).toThrow();

    saveRelayConfig(
      {
        relayUrl: "https://saved.example.com/",
        hostToken: tok,
        hostEmail: "host@lab.org",
        provider: "self-hosted",
        headers: { "X-Proxy-Auth": "saved-header" },
      },
      cfgDir,
    );

    const mode = statSync(getRelayConfigPath(cfgDir)).mode & 0o777;
    expect(mode).toBe(0o600);

    // 1. Saved values used when env & CLI overrides are empty
    const fromSaved = resolveEffectiveRelayConnection(undefined, cfgDir, {});
    expect(fromSaved.relayUrl).toBe("https://saved.example.com");
    expect(fromSaved.hostToken).toBe(tok);
    expect(fromSaved.hostEmail).toBe("host@lab.org");
    expect(fromSaved.headers["X-Proxy-Auth"]).toBe("saved-header");

    // 2. Env overrides saved
    const fromEnv = resolveEffectiveRelayConnection(undefined, cfgDir, {
      PROZEN_RELAY_URL: "https://env.example.com/",
      PROZEN_RELAY_TOKEN: "env-token-1234567890",
      CF_ACCESS_CLIENT_ID: "env-id",
      CF_ACCESS_CLIENT_SECRET: "env-sec",
    });
    expect(fromEnv.relayUrl).toBe("https://env.example.com");
    expect(fromEnv.hostToken).toBe("env-token-1234567890");
    expect(fromEnv.headers["CF-Access-Client-Id"]).toBe("env-id");
    expect(fromEnv.headers["X-Proxy-Auth"]).toBe("saved-header");

    // 3. Explicit CLI overrides win over env and saved
    const fromCli = resolveEffectiveRelayConnection(
      {
        relayUrl: "https://cli.example.com",
        hostToken: "cli-token-1234567890",
        headers: { "X-Proxy-Auth": "cli-header" },
      },
      cfgDir,
      {
        PROZEN_RELAY_URL: "https://env.example.com",
        PROZEN_RELAY_TOKEN: "env-token-1234567890",
      },
    );
    expect(fromCli.relayUrl).toBe("https://cli.example.com");
    expect(fromCli.hostToken).toBe("cli-token-1234567890");
    expect(fromCli.headers["X-Proxy-Auth"]).toBe("cli-header");

    expect(clearRelayConfig(cfgDir)).toBe(true);
    expect(readRelayConfig(cfgDir)).toBeNull();
  });

  test("publish, status, pull, and revoke work with zero env vars using saved relay.json", async () => {
    const cfgDir = makeTempDir("prozen-zero-env-cfg-");
    const docDir = makeTempDir("prozen-zero-env-doc-");
    const hostToken = "saved-profile-host-secret-token";

    const relay = new BunRelayServer({
      port: 0,
      auth: { hostSecret: hostToken, hostEmail: "owner@lab.org" },
      clientAssets: {
        clientJs: "/* js */",
        clientCss: "/* css */",
        katexCss: "/* katex */",
        getKatexFont: () => null,
      },
    });
    activeRelay = relay;

    saveRelayConfig(
      {
        relayUrl: relay.url,
        hostToken,
        hostEmail: "owner@lab.org",
        provider: "self-hosted",
      },
      cfgDir,
    );

    const status = await checkRelayStatus(undefined, cfgDir);
    expect(status.ok).toBe(true);
    expect(status.mode).toBe("prozen-relay-bun");
    expect(status.provider).toBe("self-hosted");

    const qmdPath = join(docDir, "paper.qmd");
    const htmlPath = join(docDir, "paper.html");
    writeFileSync(qmdPath, "# Hello\n\nSaved config test.\n");
    writeFileSync(htmlPath, "<html><head></head><body><p>Hello</p></body></html>");

    // Publish without passing relayUrl or hostToken!
    const pub = await publishToRelay({
      docPath: qmdPath,
      reuseHtmlPath: htmlPath,
      configDir: cfgDir,
    });
    expect(pub.mode).toBe("created");
    expect(pub.relayUrl).toBe(relay.url);

    // Pull & revoke using saved config only
    const pull = await pullFromRelay({
      target: qmdPath,
      dryRun: true,
      configDir: cfgDir,
    });
    expect(pull.sessionId).toBe(pub.sessionId);

    const rev = await revokeRelaySession({
      target: qmdPath,
      configDir: cfgDir,
    });
    expect(rev.revoked).toBe(true);
  });

  test("supports migrating and resolving secrets via .env, age encryption, pass-cli, and env modes", () => {
    clearSecretsCache();
    const cfgDir = makeTempDir("prozen-secrets-cfg-");

    // Start with plaintext relay.json
    saveRelayConfig(
      {
        relayUrl: "https://prozen.example.com",
        hostToken: "super-secret-host-token-123456",
        hostEmail: "host@example.com",
        provider: "cloudflare",
        headers: {
          "CF-Access-Client-Id": "cf-id-abc.access",
          "CF-Access-Client-Secret": "cfast_secret_xyz",
        },
      },
      cfgDir,
    );

    // 1. Migrate to `~/.config/prozen/.env` -> scrubs relay.json & stores in .env (0600)
    const toEnvFile = migrateRelaySecrets({ targetMode: "env-file", configDir: cfgDir });
    expect(toEnvFile.pendingConfirmation).toBe(false);
    expect(toEnvFile.scrubbedJson).toBe(true);
    const jsonAfterEnv = readRelayConfig(cfgDir)!;
    expect(jsonAfterEnv.hostToken).toBe("");
    expect(jsonAfterEnv.headers).toBeUndefined();
    expect(jsonAfterEnv.secrets?.mode).toBe("env-file");
    const envPath = getDefaultSecretsEnvPath(cfgDir);
    expect(existsSync(envPath)).toBe(true);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(parseDotEnv(readFileSync(envPath, "utf8")).PROZEN_RELAY_TOKEN).toBe(
      "super-secret-host-token-123456",
    );

    const resolvedFromEnvFile = resolveEffectiveRelayConnection(undefined, cfgDir, {});
    expect(resolvedFromEnvFile.hostToken).toBe("super-secret-host-token-123456");
    expect(resolvedFromEnvFile.headers["CF-Access-Client-Id"]).toBe("cf-id-abc.access");
    expect(resolvedFromEnvFile.headers["CF-Access-Client-Secret"]).toBe("cfast_secret_xyz");

    // Subsequent saveRelayConfig updates .env and keeps relay.json free of secrets!
    saveRelayConfig({ hostToken: "rotated-token-9999999999" }, cfgDir);
    expect(readRelayConfig(cfgDir)!.hostToken).toBe("");
    expect(resolveEffectiveRelayConnection(undefined, cfgDir, {}).hostToken).toBe(
      "rotated-token-9999999999",
    );

    // 2. Migrate from .env to age-encrypted file (using mock age runner)
    const mockAgeRunner: SecretCmdRunner = (cmd, opts) => {
      if (cmd[0] === "age" && cmd[1] === "-e") {
        const outIdx = cmd.indexOf("-o");
        const outPath = cmd[outIdx + 1]!;
        const encoded = Buffer.from(opts?.stdin ?? "", "utf8").toString("base64");
        writeFileSync(outPath, `MOCK_AGE_V1:${encoded}`, "utf8");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd[0] === "age" && cmd[1] === "-d") {
        const inPath = cmd[cmd.length - 1]!;
        const raw = readFileSync(inPath, "utf8");
        const decoded = Buffer.from(raw.replace(/^MOCK_AGE_V1:/, ""), "base64").toString("utf8");
        return { exitCode: 0, stdout: decoded, stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `Unexpected cmd: ${cmd.join(" ")}` };
    };

    const toAge = migrateRelaySecrets({
      targetMode: "age",
      ageRecipients: ["age1testpublickey"],
      ageIdentity: join(cfgDir, "keys.txt"),
      configDir: cfgDir,
      runCmd: mockAgeRunner,
    });
    expect(toAge.mode).toBe("age");
    expect(toAge.removedOldPlaintextEnv).toBe(true);
    expect(existsSync(envPath)).toBe(false);
    const agePath = getDefaultAgeSecretsPath(cfgDir);
    expect(existsSync(agePath)).toBe(true);
    expect(readFileSync(agePath, "utf8")).not.toContain("rotated-token-9999999999");

    const resolvedFromAge = resolveEffectiveRelayConnection(undefined, cfgDir, {}, mockAgeRunner);
    expect(resolvedFromAge.hostToken).toBe("rotated-token-9999999999");
    expect(resolvedFromAge.headers["CF-Access-Client-Id"]).toBe("cf-id-abc.access");

    // 3. Migrate to Proton Pass (`pass-cli`): requires --yes when migrating plaintext from json/env-file,
    //    writes pass:// template, and configures `pass-cli run --env-file ... --`!
    saveRelayConfig(
      {
        hostToken: "still-in-json-tok",
        headers: {
          "CF-Access-Client-Id": "cf-id-abc.access",
          "CF-Access-Client-Secret": "cfast_secret_xyz",
        },
        secrets: { mode: "json" },
      },
      cfgDir,
    );
    const passDry = migrateRelaySecrets({
      targetMode: "pass-cli",
      passVault: "LabVault",
      passItem: "Prozen Prod",
      yes: false,
      configDir: cfgDir,
    });
    expect(passDry.pendingConfirmation).toBe(true);
    expect(passDry.templateWritten).toBe(getDefaultPassCliEnvPath(cfgDir));
    const templateText = readFileSync(getDefaultPassCliEnvPath(cfgDir), "utf8");
    expect(templateText).toContain("PROZEN_RELAY_TOKEN=pass://LabVault/Prozen Prod/host_token");
    expect(templateText).toContain("CF_ACCESS_CLIENT_ID=pass://LabVault/Prozen Prod/cf_client_id");
    expect(templateText).not.toContain("still-in-json-tok");
    // Plaintext NOT scrubbed yet until confirmed!
    expect(readRelayConfig(cfgDir)!.hostToken).toBe("still-in-json-tok");

    const passConfirm = migrateRelaySecrets({
      targetMode: "pass-cli",
      passVault: "LabVault",
      passItem: "Prozen Prod",
      yes: true,
      configDir: cfgDir,
    });
    expect(passConfirm.pendingConfirmation).toBe(false);
    expect(passConfirm.scrubbedJson).toBe(true);
    const afterPass = readRelayConfig(cfgDir)!;
    expect(afterPass.hostToken).toBe("");
    expect(afterPass.secrets?.mode).toBe("exec");
    expect(afterPass.secrets?.command).toEqual([
      "pass-cli",
      "run",
      "--env-file",
      getDefaultPassCliEnvPath(cfgDir),
      "--",
    ]);
  });
});
