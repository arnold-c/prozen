import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  generateRelayToken,
  getRelayConfigPath,
  maskSecret,
  parseHeaderSpec,
  readRelayConfig,
  resolveEffectiveRelayConnection,
  saveRelayConfig,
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
});
