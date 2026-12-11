import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { readRelayConfig, saveRelayConfig } from "../cli/src/relay-config.ts";
import { readPublishedRegistry, savePublishedSession } from "../cli/src/relay-client.ts";
import {
  deployCloudflareRelay,
  destroyCloudflareRelay,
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

    // Verify GET /admin/sessions lists private R2 `_index/sessions/*.json` entries (host-secret gated)
    const indexEntries = new Map<string, string>([
      [
        "_index/sessions/paper-a.json",
        JSON.stringify({
          sessionId: "paper-a",
          rootFile: "paper.qmd",
          revoked: false,
          branchCount: 2,
          updatedAt: "2026-12-11T05:00:00Z",
        }),
      ],
      [
        "_index/sessions/paper-b.json",
        JSON.stringify({
          sessionId: "paper-b",
          rootFile: "paper.qmd",
          revoked: true,
          branchCount: 1,
          updatedAt: "2026-12-11T06:00:00Z",
        }),
      ],
    ]);
    const indexEnv = {
      PROZEN_HOST_SECRET: "super-secret-host-token-123456",
      ASSETS_BUCKET: {
        list: async (opts?: { prefix?: string }) => ({
          objects: Array.from(indexEntries.keys())
            .filter((k) => !opts?.prefix || k.startsWith(opts.prefix))
            .map((key) => ({ key })),
          truncated: false,
        }),
        get: async (key: string) => {
          const raw = indexEntries.get(key);
          if (!raw) return null;
          const bytes = new TextEncoder().encode(raw);
          return {
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          };
        },
      },
    };
    const unauthList = await workerMod.default.fetch(
      new Request("https://prozen.lab.org/admin/sessions"),
      indexEnv,
    );
    expect(unauthList.status).toBe(403);
    const authList = await workerMod.default.fetch(
      new Request("https://prozen.lab.org/admin/sessions", {
        headers: { Authorization: "Bearer super-secret-host-token-123456" },
      }),
      indexEnv,
    );
    expect(authList.status).toBe(200);
    const listJson = (await authList.json()) as { sessions: Array<{ sessionId: string; revoked: boolean }> };
    expect(listJson.sessions.map((s) => s.sessionId)).toEqual(["paper-b", "paper-a"]);
    expect(listJson.sessions[0]!.revoked).toBe(true);

    // Verify DELETE /admin/assets requires host secret and paginates R2 object deletion
    const r2Keys = new Set(["blob/aaa", "blob/bbb", "blob/ccc"]);
    const deletedBatches: Array<string | string[]> = [];
    const mockEnv = {
      PROZEN_HOST_SECRET: "super-secret-host-token-123456",
      ASSETS_BUCKET: {
        list: async (opts?: { cursor?: string }) => {
          if (!opts?.cursor) {
            return {
              objects: [{ key: "blob/aaa" }, { key: "blob/bbb" }],
              truncated: true,
              cursor: "page-2",
            };
          }
          return {
            objects: [{ key: "blob/ccc" }],
            truncated: false,
          };
        },
        delete: async (keys: string | string[]) => {
          deletedBatches.push(keys);
          for (const k of Array.isArray(keys) ? keys : [keys]) r2Keys.delete(k);
        },
      },
    };

    const unauthPurge = await workerMod.default.fetch(
      new Request("https://prozen.lab.org/admin/assets", { method: "DELETE" }),
      mockEnv,
    );
    expect(unauthPurge.status).toBe(403);
    expect(r2Keys.size).toBe(3);

    const authPurge = await workerMod.default.fetch(
      new Request("https://prozen.lab.org/admin/assets", {
        method: "DELETE",
        headers: { Authorization: "Bearer super-secret-host-token-123456" },
      }),
      mockEnv,
    );
    expect(authPurge.status).toBe(200);
    expect(await authPurge.json()).toEqual({ ok: true, deleted: 3, truncated: false });
    expect(r2Keys.size).toBe(0);
    expect(deletedBatches).toEqual([["blob/aaa", "blob/bbb"], ["blob/ccc"]]);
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

  test("destroyCloudflareRelay supports dry-run, R2 purge + Worker/bucket deletion + local cleanup, and non-empty bucket fallback", async () => {
    const cfgDir = makeTempDir("prozen-destroy-cfg-");
    const docDir = makeTempDir("prozen-destroy-doc-");

    saveRelayConfig(
      {
        relayUrl: "https://prozen.lab.org",
        hostToken: "super-secret-host-token-123456",
        hostEmail: "owner@lab.org",
        provider: "cloudflare",
        headers: {
          "CF-Access-Client-Id": "cf-id",
          "CF-Access-Client-Secret": "cf-secret",
        },
        deployConfig: {
          workerName: "lab-prozen",
          bucketName: "lab-prozen-assets",
          customDomain: "prozen.lab.org",
          workersDev: false,
        },
      },
      cfgDir,
    );

    savePublishedSession(
      {
        sessionId: "paper-1111",
        relayUrl: "https://prozen.lab.org",
        rootFile: join(docDir, "paper1.qmd"),
        docDir,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      cfgDir,
    );
    savePublishedSession(
      {
        sessionId: "paper-other",
        relayUrl: "https://other-relay.example.com",
        rootFile: join(docDir, "paper2.qmd"),
        docDir,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      cfgDir,
    );

    const calls: string[][] = [];
    const fetchCalls: Array<{ url: string; method?: string; headers: Record<string, string> }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      fetchCalls.push({ url: String(input), method: init?.method, headers: hdrs });
      return Response.json({ ok: true, deleted: 7, truncated: false });
    }) as unknown as typeof fetch;

    const mockRunner = (cmd: string[]) => {
      calls.push(cmd);
      return { exitCode: 0, stdout: "Deleted", stderr: "" };
    };

    // 1. Dry-run without `yes: true` does not call fetch, wrangler, or delete config
    const dryRes = await destroyCloudflareRelay({
      cliCmd: ["wrangler"],
      configDir: cfgDir,
      runCmd: mockRunner,
      fetchFn: mockFetch,
    });
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.workerName).toBe("lab-prozen");
    expect(dryRes.bucketName).toBe("lab-prozen-assets");
    expect(calls.length).toBe(0);
    expect(fetchCalls.length).toBe(0);
    expect(readRelayConfig(cfgDir)).not.toBeNull();

    // 2. Confirmed teardown purges R2 via DELETE /admin/assets, deletes Worker & R2 bucket, clears config + matching sessions
    const res = await destroyCloudflareRelay({
      yes: true,
      cliCmd: ["wrangler"],
      configDir: cfgDir,
      runCmd: mockRunner,
      fetchFn: mockFetch,
    });
    expect(res.dryRun).toBe(false);
    expect(res.purgedObjects).toBe(7);
    expect(res.workerDeleted).toBe(true);
    expect(res.bucketDeleted).toBe(true);
    expect(res.configCleared).toBe(true);
    expect(res.removedPublishedSessions).toBe(1);

    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0]!.url).toBe("https://prozen.lab.org/admin/assets");
    expect(fetchCalls[0]!.method).toBe("DELETE");
    expect(fetchCalls[0]!.headers["Authorization"]).toBe("Bearer super-secret-host-token-123456");
    expect(fetchCalls[0]!.headers["CF-Access-Client-Id"]).toBe("cf-id");
    expect(fetchCalls[0]!.headers["CF-Access-Client-Secret"]).toBe("cf-secret");

    expect(calls).toEqual([
      ["wrangler", "delete", "--name", "lab-prozen", "--force"],
      ["wrangler", "r2", "bucket", "delete", "lab-prozen-assets"],
    ]);
    expect(readRelayConfig(cfgDir)).toBeNull();
    // Unrelated relay's published session is preserved
    const remaining = Object.values(readPublishedRegistry(cfgDir).sessions);
    expect(remaining.map((s) => s.sessionId)).toEqual(["paper-other"]);

    // 3. Fallback when older Worker lacks /admin/assets and R2 bucket is non-empty
    const calls2: string[][] = [];
    const fallbackRes = await destroyCloudflareRelay({
      yes: true,
      workerName: "old-worker",
      bucketName: "old-bucket",
      relay: { relayUrl: "https://old.workers.dev", hostToken: "super-secret-host-token-123456" },
      cliCmd: ["wrangler"],
      configDir: cfgDir,
      fetchFn: (async () => new Response("Not found", { status: 404 })) as unknown as typeof fetch,
      runCmd: (cmd) => {
        calls2.push(cmd);
        if (cmd.includes("bucket")) {
          return { exitCode: 1, stdout: "", stderr: "Error: The bucket you tried to delete is not empty (10008)" };
        }
        return { exitCode: 0, stdout: "Deleted", stderr: "" };
      },
    });
    expect(fallbackRes.workerDeleted).toBe(true);
    expect(fallbackRes.bucketDeleted).toBe(false);
    expect(fallbackRes.bucketWarning).toContain("Empty bucket");
    expect(calls2).toEqual([
      ["wrangler", "delete", "--name", "old-worker", "--force"],
      ["wrangler", "r2", "bucket", "delete", "old-bucket"],
    ]);

    // 4. --keep-bucket skips purge and bucket delete
    const calls3: string[][] = [];
    let fetchCalled3 = false;
    const keepRes = await destroyCloudflareRelay({
      yes: true,
      keepBucket: true,
      workerName: "lab-prozen",
      bucketName: "lab-prozen-assets",
      relay: { relayUrl: "https://prozen.lab.org", hostToken: "super-secret-host-token-123456" },
      cliCmd: ["wrangler"],
      configDir: cfgDir,
      fetchFn: (async () => {
        fetchCalled3 = true;
        return Response.json({ ok: true, deleted: 0 });
      }) as unknown as typeof fetch,
      runCmd: (cmd) => {
        calls3.push(cmd);
        return { exitCode: 0, stdout: "Deleted", stderr: "" };
      },
    });
    expect(fetchCalled3).toBe(false);
    expect(keepRes.workerDeleted).toBe(true);
    expect(keepRes.bucketDeleted).toBe(false);
    expect(calls3).toEqual([["wrangler", "delete", "--name", "lab-prozen", "--force"]]);
  });
});
