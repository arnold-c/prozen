import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { readRelayConfig } from "../cli/src/relay-config.ts";
import {
  deployCloudflareRelay,
  exportDockerRelay,
  extractDeployedUrlFromOutput,
  materializeCloudflareDeployDir,
} from "../cli/src/relay-deploy.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures
    }
  }
});

describe("Slice 3: Standalone binary relay deploy & export (Cloudflare + Docker)", () => {
  test("materializeCloudflareDeployDir writes a runnable ESM Worker bundle with synthesized assets and wrangler.toml", async () => {
    const outDir = makeTempDir("prozen-cf-export-");
    const res = materializeCloudflareDeployDir(outDir, {
      workerName: "lab-prozen",
      bucketName: "lab-prozen-assets",
      customDomain: "prozen.lab.org",
      workersDev: false,
      hostEmail: "pi@lab.org",
      cfAccessTeamDomain: "labteam.cloudflareaccess.com",
      cfAccessAud: "aud-12345",
    });

    expect(res.files.length).toBe(3);
    const toml = readFileSync(join(outDir, "wrangler.toml"), "utf8");
    expect(toml).toContain('name = "lab-prozen"');
    expect(toml).toContain('main = "worker.mjs"');
    expect(toml).toContain('new_sqlite_classes = ["ProzenSessionDO"]');
    expect(toml).toContain('bucket_name = "lab-prozen-assets"');
    expect(toml).toContain('workers_dev = false');
    expect(toml).toContain('pattern = "prozen.lab.org", custom_domain = true');
    expect(toml).toContain('CF_ACCESS_TEAM_DOMAIN = "labteam.cloudflareaccess.com"');
    expect(toml).toContain('CF_ACCESS_AUD = "aud-12345"');

    // Verify synthesized worker-assets.mjs has client JS, CSS, KaTeX CSS, and all 20 woff2 fonts
    const assetsMod = (await import(pathToFileURL(join(outDir, "worker-assets.mjs")).href)) as {
      WORKER_CLIENT_JS: string;
      WORKER_CLIENT_CSS: string;
      WORKER_KATEX_CSS: string;
      WORKER_KATEX_FONTS_BASE64: Record<string, string>;
    };
    expect(assetsMod.WORKER_CLIENT_JS.length).toBeGreaterThan(10_000);
    expect(assetsMod.WORKER_CLIENT_CSS).toContain(".prozen-pill");
    expect(assetsMod.WORKER_KATEX_CSS).toContain("fonts/KaTeX_Main-Regular.woff2");
    expect(Object.keys(assetsMod.WORKER_KATEX_FONTS_BASE64).length).toBe(20);

    // Dynamically import the materialized standalone worker.mjs and invoke /health!
    const workerMod = (await import(pathToFileURL(join(outDir, "worker.mjs")).href)) as {
      default: { fetch: (req: Request, env: Record<string, unknown>) => Promise<Response> };
      ProzenSessionDO: unknown;
    };
    expect(typeof workerMod.ProzenSessionDO).toBe("function");
    const healthRes = await workerMod.default.fetch(new Request("https://prozen.lab.org/health"), {});
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: "ok", mode: "prozen-relay" });
  });

  test("deployCloudflareRelay orchestrates R2 create, deploy, secret put, and saves relay.json (reusing token on re-deploy)", () => {
    const cfgDir = makeTempDir("prozen-deploy-cfg-");
    const calls: Array<{ cmd: string[]; stdin?: string; hasToml: boolean; hasWorker: boolean }> = [];

    expect(
      extractDeployedUrlFromOutput(
        "Read https://developers.cloudflare.com/cf/\nDeployed prozen-relay\n  https://prozen-relay.myacct.workers.dev\n",
      ),
    ).toBe("https://prozen-relay.myacct.workers.dev");

    const mockRunner = (cmd: string[], opts: { cwd: string; stdin?: string }) => {
      calls.push({
        cmd,
        stdin: opts.stdin,
        hasToml: existsSync(join(opts.cwd, "wrangler.toml")),
        hasWorker: existsSync(join(opts.cwd, "worker.mjs")),
      });
      if (cmd.includes("create")) {
        return { exitCode: 1, stdout: "", stderr: "Error: Bucket already exists (10004)" };
      }
      if (cmd.includes("deploy")) {
        return {
          exitCode: 0,
          stdout: "Uploaded prozen-relay\n  https://prozen-relay.lab.workers.dev\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "Success", stderr: "" };
    };

    const res1 = deployCloudflareRelay({
      cliCmd: ["wrangler"],
      hostEmail: "owner@lab.org",
      configDir: cfgDir,
      runCmd: mockRunner,
    });

    expect(res1.generatedNewToken).toBe(true);
    expect(res1.hostToken.length).toBe(64);
    expect(res1.relayUrl).toBe("https://prozen-relay.lab.workers.dev");
    expect(calls.length).toBe(3);
    expect(calls[0]!.cmd).toEqual(["wrangler", "r2", "bucket", "create", "prozen-relay-assets"]);
    expect(calls[1]!.cmd).toEqual(["wrangler", "deploy"]);
    expect(calls[2]!.cmd).toEqual(["wrangler", "secret", "put", "PROZEN_HOST_SECRET"]);
    expect(calls[2]!.stdin).toBe(res1.hostToken);
    expect(calls.every((c) => c.hasToml && c.hasWorker)).toBe(true);

    // Saved profile persists relayUrl + hostToken + provider
    const saved = readRelayConfig(cfgDir);
    expect(saved?.relayUrl).toBe("https://prozen-relay.lab.workers.dev");
    expect(saved?.hostToken).toBe(res1.hostToken);
    expect(saved?.provider).toBe("cloudflare");

    // Re-deploy with custom domain + Zero Trust Access saves deployConfig
    let lastToml = "";
    const trackingRunner = (cmd: string[], opts: { cwd: string; stdin?: string }) => {
      if (cmd.includes("deploy")) {
        lastToml = readFileSync(join(opts.cwd, "wrangler.toml"), "utf8");
      }
      return mockRunner(cmd, opts);
    };

    const res2 = deployCloudflareRelay({
      cliCmd: ["wrangler"],
      customDomain: "prozen.lab.org",
      workersDev: false,
      cfAccessTeamDomain: "labteam.cloudflareaccess.com",
      cfAccessAud: "aud-saved-123",
      cfAccessClientId: "cf-id",
      cfAccessClientSecret: "cf-secret",
      configDir: cfgDir,
      runCmd: trackingRunner,
    });
    expect(res2.generatedNewToken).toBe(false);
    expect(res2.hostToken).toBe(res1.hostToken);
    expect(res2.relayUrl).toBe("https://prozen.lab.org");

    // Subsequent upgrade deploy with NO domain/Access flags automatically preserves them!
    lastToml = "";
    const res3 = deployCloudflareRelay({
      cliCmd: ["wrangler"],
      skipBucket: true,
      skipSecret: true,
      configDir: cfgDir,
      runCmd: trackingRunner,
    });
    expect(res3.relayUrl).toBe("https://prozen.lab.org");
    expect(lastToml).toContain('pattern = "prozen.lab.org", custom_domain = true');
    expect(lastToml).toContain("workers_dev = false");
    expect(lastToml).toContain('CF_ACCESS_TEAM_DOMAIN = "labteam.cloudflareaccess.com"');
    expect(lastToml).toContain('CF_ACCESS_AUD = "aud-saved-123"');
  });

  test("exportDockerRelay writes complete self-hosted Dockerfile, compose, Caddyfile, and .env.example", () => {
    const outDir = makeTempDir("prozen-docker-export-");
    const res = exportDockerRelay({
      outDir,
      domain: "papers.myuni.edu",
      port: 9090,
    });

    expect(res.files.length).toBe(5);
    const dockerfile = readFileSync(join(outDir, "Dockerfile"), "utf8");
    const compose = readFileSync(join(outDir, "docker-compose.yml"), "utf8");
    const caddy = readFileSync(join(outDir, "Caddyfile"), "utf8");
    const envEx = readFileSync(join(outDir, ".env.example"), "utf8");

    expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/prozen", "relay", "serve"]');
    expect(dockerfile).toContain("ENV PORT=9090");
    expect(compose).toContain("prozen-data:/data");
    expect(caddy).toContain("papers.myuni.edu");
    expect(caddy).toContain("flush_interval -1");
    expect(envEx).toContain("PROZEN_S3_ENDPOINT");
    expect(envEx).toContain("PROZEN_OIDC_ISSUER");
    expect(envEx).toContain("PROZEN_TRUSTED_EMAIL_HEADER");
  });
});
