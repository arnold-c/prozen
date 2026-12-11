import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { type PreviewManifest, MANIFEST_VERSION } from "@prozen/shared";
import {
  type SessionAccessPolicy,
  authenticateSessionRequest,
  clearJwksCache,
} from "../relay/src/auth.ts";
import { BunRelayServer } from "../relay/src/bun-server.ts";
import { FsAssetStore } from "../relay/src/fs-asset-store.ts";
import { S3AssetStore } from "../relay/src/s3-asset-store.ts";

const tempDirs: string[] = [];
let activeRelays: BunRelayServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function generateRsaKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pub = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    privateKey: pair.privateKey,
    jwk: { kid, kty: pub.kty!, alg: "RS256", use: "sig", n: pub.n!, e: pub.e! },
  };
}

async function signOidcJwt(
  privateKey: CryptoKey,
  kid: string,
  claims: Record<string, unknown>,
): Promise<string> {
  const enc = new TextEncoder();
  const h = toBase64Url(enc.encode(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })));
  const p = toBase64Url(enc.encode(JSON.stringify(claims)));
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, enc.encode(`${h}.${p}`)),
  );
  return `${h}.${p}.${toBase64Url(sig)}`;
}

afterEach(() => {
  for (const r of activeRelays) r.close();
  activeRelays = [];
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures
    }
  }
});

describe("Slice 2: Provider-agnostic FsAssetStore, S3AssetStore, persistent BunRelayServer, and OIDC/proxy auth", () => {
  test("FsAssetStore supports buffered & streaming put/get/delete and rejects traversal keys", async () => {
    const dir = makeTempDir("prozen-fs-store-");
    const store = new FsAssetStore(dir);

    expect(await store.has("blob/abc")).toBe(false);
    await store.put("blob/abc", new TextEncoder().encode("<svg>disk</svg>"), "image/svg+xml");
    expect(await store.has("blob/abc")).toBe(true);

    const got = await store.get("blob/abc");
    expect(got?.contentType).toBe("image/svg+xml");
    expect(new TextDecoder().decode(got!.body)).toBe("<svg>disk</svg>");

    // Streaming put & get
    const streamIn = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("chunk-1-"));
        c.enqueue(new TextEncoder().encode("chunk-2"));
        c.close();
      },
    });
    await store.putStream("blob/streamed", streamIn, "text/plain");
    const streamedOut = await store.getStream("blob/streamed");
    expect(streamedOut?.contentType).toBe("text/plain");
    expect(streamedOut?.size).toBe(15);
    expect(await new Response(streamedOut!.body).text()).toBe("chunk-1-chunk-2");

    await store.delete("blob/abc");
    expect(await store.has("blob/abc")).toBe(false);

    // Path traversal strictly rejected
    await expect(store.has("../etc/passwd")).rejects.toThrow(/Unsafe asset key/);
    await expect(store.put("blob/../../evil", new Uint8Array(1), "text/plain")).rejects.toThrow(
      /Unsafe asset key/,
    );
  });

  test("S3AssetStore signs AWS SigV4 requests and streams objects against any S3-compatible endpoint", async () => {
    const objects = new Map<string, { body: Uint8Array; contentType: string }>();
    const seenAuthHeaders: Array<{ method: string; path: string; auth: string; sha: string }> = [];

    const mockS3 = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization") ?? "";
        const sha = req.headers.get("x-amz-content-sha256") ?? "";
        seenAuthHeaders.push({ method: req.method, path: url.pathname, auth, sha });

        if (!auth.startsWith("AWS4-HMAC-SHA256 Credential=AKIA_TEST/")) {
          return new Response("Forbidden", { status: 403 });
        }

        const key = url.pathname;
        if (req.method === "HEAD") {
          return new Response(null, { status: objects.has(key) ? 200 : 404 });
        }
        if (req.method === "PUT") {
          const body = new Uint8Array(await req.arrayBuffer());
          objects.set(key, {
            body,
            contentType: req.headers.get("content-type") || "application/octet-stream",
          });
          return new Response(null, { status: 200 });
        }
        if (req.method === "GET") {
          const item = objects.get(key);
          if (!item) return new Response("Not Found", { status: 404 });
          return new Response(new Uint8Array(item.body), {
            headers: {
              "Content-Type": item.contentType,
              "Content-Length": String(item.body.byteLength),
            },
          });
        }
        if (req.method === "DELETE") {
          objects.delete(key);
          return new Response(null, { status: 204 });
        }
        return new Response("Method Not Allowed", { status: 405 });
      },
    });

    try {
      const store = new S3AssetStore({
        endpoint: `http://127.0.0.1:${mockS3.port}`,
        bucket: "my-papers",
        region: "us-west-004",
        accessKeyId: "AKIA_TEST",
        secretAccessKey: "SUPER_SECRET_S3_KEY",
        prefix: "prozen-assets",
        forcePathStyle: true,
      });

      expect(await store.has("blob/fig1")).toBe(false);

      await store.put("blob/fig1", new TextEncoder().encode("<svg>S3_PLOT</svg>"), "image/svg+xml");
      expect(await store.has("blob/fig1")).toBe(true);

      const got = await store.get("blob/fig1");
      expect(got?.contentType).toBe("image/svg+xml");
      expect(new TextDecoder().decode(got!.body)).toBe("<svg>S3_PLOT</svg>");

      // Streaming PUT uses UNSIGNED-PAYLOAD & streaming GET preserves content-length
      const upStream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("streamed-to-s3"));
          c.close();
        },
      });
      await store.putStream("blob/fig2", upStream, "text/plain");
      const downStream = await store.getStream("blob/fig2");
      expect(downStream?.size).toBe(14);
      expect(await new Response(downStream!.body).text()).toBe("streamed-to-s3");

      await store.delete("blob/fig1");
      expect(await store.has("blob/fig1")).toBe(false);

      // Verify SigV4 path, credential scope, and UNSIGNED-PAYLOAD on putStream
      expect(seenAuthHeaders.some((h) => h.path === "/my-papers/prozen-assets/blob/fig1")).toBe(true);
      expect(seenAuthHeaders.every((h) => h.auth.includes("/us-west-004/s3/aws4_request"))).toBe(true);
      expect(
        seenAuthHeaders.some(
          (h) => h.method === "PUT" && h.path.endsWith("/fig2") && h.sha === "UNSIGNED-PAYLOAD",
        ),
      ).toBe(true);
    } finally {
      mockS3.stop(true);
    }
  });

  test("persistent BunRelayServer preserves SQLite sessions, history, and FsAssetStore blobs across restarts", async () => {
    const dataDir = makeTempDir("prozen-persist-relay-");
    const hostSecret = "persistent-relay-host-secret";
    const clientAssets = {
      clientJs: "/* js */",
      clientCss: "/* css */",
      katexCss: "/* katex */",
      getKatexFont: () => null,
    };

    const manifest: PreviewManifest = {
      version: MANIFEST_VERSION,
      rootFile: "paper.qmd",
      projectDir: "/paper",
      docDir: "/paper",
      renderedAt: "2026-12-11T00:00:00Z",
      watchedFiles: ["paper.qmd"],
      regions: {},
      cells: {},
      inlines: {},
      xrefs: {},
      citations: {},
    };

    const figBytes = new TextEncoder().encode("<svg>PERSISTED_PLOT</svg>");
    const figSha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", figBytes)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    // Instance 1: upload asset + publish session + create checkpoint, then shut down
    const relay1 = new BunRelayServer({
      port: 0,
      dataDir,
      auth: { hostSecret, hostEmail: "host@lab.org" },
      clientAssets,
    });
    activeRelays.push(relay1);

    const putRes = await fetch(`${relay1.url}/admin/assets/${figSha}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${hostSecret}`, "Content-Type": "image/svg+xml" },
      body: figBytes,
    });
    expect(putRes.status).toBe(201);

    const pubRes = await fetch(`${relay1.url}/admin/sessions/persisted-doc/publish`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hostSecret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "persisted-doc",
        rootFile: "paper.qmd",
        html: '<html><head></head><body><img src="figs/p.svg" /></body></html>',
        assets: { "figs/p.svg": { sha256: figSha, contentType: "image/svg+xml" } },
        manifest,
        files: { "paper.qmd": "# Study\n\nPersisted prose.\n" },
        accessPolicy: {
          hostEmail: "host@lab.org",
          editors: [],
          commenters: [],
          viewers: [],
          editToken: "persist-edit-tok",
        },
        message: "Survives restart",
      }),
    });
    expect(pubRes.status).toBe(201);

    relay1.close();
    activeRelays = [];

    // Instance 2: brand-new server pointed at the same dataDir!
    const relay2 = new BunRelayServer({
      port: 0,
      dataDir,
      auth: { hostSecret, hostEmail: "host@lab.org" },
      clientAssets,
    });
    activeRelays.push(relay2);

    const assetRes = await fetch(
      `${relay2.url}/s/persisted-doc/assets/figs/p.svg?token=persist-edit-tok`,
    );
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toBe("<svg>PERSISTED_PLOT</svg>");

    const pullRes = await fetch(`${relay2.url}/admin/sessions/persisted-doc/pull`, {
      headers: { Authorization: `Bearer ${hostSecret}` },
    });
    expect(pullRes.status).toBe(200);
    const pullJson = (await pullRes.json()) as { currentFiles: Record<string, string> };
    expect(pullJson.currentFiles["paper.qmd"]).toContain("Persisted prose.");
  });

  test("authenticateSessionRequest supports generic OIDC RS256 JWKS and trusted reverse-proxy headers", async () => {
    clearJwksCache();
    const key = await generateRsaKey("oidc-kid-1");
    const now = Math.floor(Date.now() / 1000);
    const policy: SessionAccessPolicy = {
      hostEmail: "host@lab.org",
      editors: ["alice@uni.edu"],
      commenters: ["reviewer@uni.edu"],
      viewers: [],
    };

    // 1. Generic OIDC RS256 JWT (Keycloak / Authentik / Auth0 / etc.)
    const jwt = await signOidcJwt(key.privateKey, "oidc-kid-1", {
      iss: "https://auth.myuni.edu/realms/research",
      aud: "prozen-relay-client",
      email: "alice@uni.edu",
      name: "Alice Researcher",
      exp: now + 3600,
    });

    const oidcRes = await authenticateSessionRequest(
      new Request("https://relay.myuni.edu/s/doc1", {
        headers: { "X-Auth-Request-Access-Token": jwt },
      }),
      policy,
      {
        hostSecret: "host-secret-min-16-chars",
        oidc: {
          issuer: "https://auth.myuni.edu/realms/research",
          jwksUri: "https://auth.myuni.edu/realms/research/protocol/openid-connect/certs",
          audience: "prozen-relay-client",
        },
        fetchJwks: async () => ({ keys: [key.jwk] }),
      },
    );
    expect(oidcRes.ok).toBe(true);
    if (oidcRes.ok) {
      expect(oidcRes.actor.role).toBe("editor");
      expect(oidcRes.actor.authMethod).toBe("oidc");
      expect(oidcRes.actor.name).toBe("Alice Researcher");
      expect(oidcRes.actor.capabilities.canFullRender).toBe(false);
      expect(oidcRes.actor.capabilities.canResync).toBe(false);
    }

    // 2. Trusted reverse-proxy headers (Authelia / OAuth2-Proxy / Tailscale)
    const proxyRes = await authenticateSessionRequest(
      new Request("https://relay.myuni.edu/s/doc1", {
        headers: {
          "Remote-Email": "reviewer@uni.edu",
          "Remote-Name": "Dr. Reviewer",
        },
      }),
      policy,
      {
        hostSecret: "host-secret-min-16-chars",
        trustedProxyAuth: { emailHeader: "Remote-Email", nameHeader: "Remote-Name" },
      },
    );
    expect(proxyRes.ok).toBe(true);
    if (proxyRes.ok) {
      expect(proxyRes.actor.role).toBe("commenter");
      expect(proxyRes.actor.authMethod).toBe("proxy");
      expect(proxyRes.actor.capabilities.canEdit).toBe(false);
      expect(proxyRes.actor.capabilities.canComment).toBe(true);
    }

    // Unknown user blocked with 403
    const deniedRes = await authenticateSessionRequest(
      new Request("https://relay.myuni.edu/s/doc1", {
        headers: { "Remote-Email": "stranger@other.org" },
      }),
      policy,
      {
        hostSecret: "host-secret-min-16-chars",
        trustedProxyAuth: { emailHeader: "Remote-Email" },
      },
    );
    expect(deniedRes.ok).toBe(false);
    if (!deniedRes.ok) expect(deniedRes.status).toBe(403);
  });
});
