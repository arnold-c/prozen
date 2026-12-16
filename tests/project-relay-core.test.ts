import { describe, expect, test } from "bun:test";
import { MANIFEST_VERSION, type PreviewManifest, type ServerToClientMessage } from "@prozen/shared";
import { BunRelayServer } from "../relay/src/bun-server.ts";
import { injectRelayClientRuntime } from "../relay/src/html-inject.ts";
import type { RelayClientAssets } from "../relay/src/session-controller.ts";

const DUMMY_CLIENT_ASSETS: RelayClientAssets = {
  clientJs: "// relay client",
  clientCss: "/* relay css */",
  katexCss: "/* katex */",
  getKatexFont: () => null,
};

function makePageManifest(route: string, sourceFile: string): PreviewManifest {
  return {
    version: MANIFEST_VERSION,
    rootFile: sourceFile,
    projectDir: "/tmp/book",
    docDir: "/tmp/book",
    renderedAt: "2026-12-16T00:00:00.000Z",
    projectType: "book",
    pageRoute: route,
    pages: [
      { route: "index.html", sourceFile: "index.qmd", title: "Preface", files: ["index.qmd"] },
      {
        route: "chapters/01-intro.html",
        sourceFile: "chapters/01-intro.qmd",
        title: "Intro",
        files: ["chapters/01-intro.qmd"],
      },
    ],
    watchedFiles: ["index.qmd", "chapters/01-intro.qmd"],
    regions: {
      [sourceFile]: [
        { regionId: `r_${sourceFile}_0`, chunkIndex: 0, startLine: 1, endLine: 3, sectionIds: [] },
      ],
    },
    cells: {},
    inlines: {},
    xrefs: {},
    citations: {},
  };
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("Phase 3.1: Multi-page Relay storage, routing, and branch-preserving URL rewriting", () => {
  test("injectRelayClientRuntime rewrites nested page assets and branch-preserving cross-page links", () => {
    const html = [
      "<!doctype html><html><head>",
      '<script src="../site_libs/quarto.js"></script>',
      "</head><body>",
      '<a href="../index.html">Preface</a>',
      '<a href="02-methods.html#sec-methods">Next</a>',
      '<img src="01-intro_files/fig1.png" />',
      '<img src="../../secret.png" />',
      "</body></html>",
    ].join("");

    const allowedAssets = {
      "site_libs/quarto.js": { sha256: "a".repeat(64), contentType: "application/javascript" },
      "chapters/01-intro_files/fig1.png": { sha256: "b".repeat(64), contentType: "image/png" },
    };
    const knownRoutes = ["index.html", "chapters/01-intro.html", "chapters/02-methods.html"];

    // Main branch
    const mainInjected = injectRelayClientRuntime(html, {
      basePath: "/s/my-book",
      sessionId: "my-book",
      branchId: "main",
      pageRoute: "chapters/01-intro.html",
      knownRoutes,
      allowedAssets,
    });
    expect(mainInjected).toContain('<meta name="prozen-page" content="chapters/01-intro.html" />');
    expect(mainInjected).toContain('src="/s/my-book/assets/site_libs/quarto.js"');
    expect(mainInjected).toContain('src="/s/my-book/assets/chapters/01-intro_files/fig1.png"');
    expect(mainInjected).toContain('href="/s/my-book/index.html"');
    expect(mainInjected).toContain('href="/s/my-book/chapters/02-methods.html#sec-methods"');
    // Unallowlisted secret path is never rewritten to /assets/
    expect(mainInjected).not.toContain("/assets/secret.png");

    // Non-main branch preserves `/b/review/` on all cross-page links while keeping shared `/assets/`
    const branchInjected = injectRelayClientRuntime(html, {
      basePath: "/s/my-book",
      sessionId: "my-book",
      branchId: "review",
      pageRoute: "chapters/01-intro.html",
      knownRoutes,
      allowedAssets,
    });
    expect(branchInjected).toContain('<meta name="prozen-branch" content="review" />');
    expect(branchInjected).toContain('href="/s/my-book/b/review/index.html"');
    expect(branchInjected).toContain('href="/s/my-book/b/review/chapters/02-methods.html#sec-methods"');
    expect(branchInjected).toContain('src="/s/my-book/assets/site_libs/quarto.js"');
  });

  test("BunRelayServer serves multi-page sessions, search.json, branch routes, and page-scoped WS manifests", async () => {
    const hostSecret = "host-secret-multi-page-test-123";
    const relay = new BunRelayServer({
      port: 0,
      auth: { hostSecret },
      clientAssets: DUMMY_CLIENT_ASSETS,
    });

    try {
      const quartoJs = "// quarto site_libs";
      const searchJson = JSON.stringify([{ objectID: "index.html", title: "Preface" }]);
      const quartoJsHash = await sha256Hex(quartoJs);
      const searchJsonHash = await sha256Hex(searchJson);

      // Upload allowlisted assets via /admin/assets/:sha256
      for (const [hash, body, ct] of [
        [quartoJsHash, quartoJs, "application/javascript"],
        [searchJsonHash, searchJson, "application/json"],
      ] as const) {
        const putRes = await fetch(`${relay.url}/admin/assets/${hash}`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${hostSecret}`,
            "content-type": ct,
          },
          body,
        });
        expect(putRes.status).toBe(201);
      }

      const indexManifest = makePageManifest("index.html", "index.qmd");
      const ch1Manifest = makePageManifest("chapters/01-intro.html", "chapters/01-intro.qmd");

      const publishRes = await fetch(`${relay.url}/admin/sessions/demo-book/publish`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${hostSecret}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          mode: "create",
          sessionId: "demo-book",
          rootFile: "_quarto.yml",
          title: "Demo Book",
          defaultRoute: "index.html",
          manifest: indexManifest,
          pages: {
            "index.html": {
              html: '<!doctype html><html><head><script src="site_libs/quarto.js"></script></head><body><a href="chapters/01-intro.html">Ch1</a></body></html>',
              manifest: indexManifest,
            },
            "chapters/01-intro.html": {
              html: '<!doctype html><html><head><script src="../site_libs/quarto.js"></script></head><body><a href="../index.html">Home</a></body></html>',
              manifest: ch1Manifest,
            },
          },
          assets: {
            "site_libs/quarto.js": { sha256: quartoJsHash, contentType: "application/javascript" },
            "search.json": { sha256: searchJsonHash, contentType: "application/json" },
          },
          files: {
            "index.qmd": "# Preface\n\nWelcome.\n",
            "chapters/01-intro.qmd": "# Intro\n\nChapter one.\n",
          },
          accessPolicy: {
            editors: [],
            commenters: [],
            viewers: [],
            editToken: "edit-tok",
            requireToken: true,
          },
        }),
      });
      expect(publishRes.status).toBe(201);

      // 1. Direct page load with ?token= sets cookie and redirects to clean nested route
      const redirRes = await fetch(
        `${relay.url}/s/demo-book/chapters/01-intro.html?token=edit-tok`,
        { redirect: "manual" },
      );
      expect(redirRes.status).toBe(302);
      expect(redirRes.headers.get("location")).toBe("/s/demo-book/chapters/01-intro.html");
      const cookie = redirRes.headers.get("set-cookie")!.split(";")[0]!;

      // 2. Fetch root & nested page HTML with cookie
      const ch1Res = await fetch(`${relay.url}/s/demo-book/chapters/01-intro.html`, {
        headers: { cookie },
      });
      expect(ch1Res.status).toBe(200);
      const ch1Html = await ch1Res.text();
      expect(ch1Html).toContain('<meta name="prozen-page" content="chapters/01-intro.html" />');
      expect(ch1Html).toContain('href="/s/demo-book/index.html"');
      expect(ch1Html).toContain('src="/s/demo-book/assets/site_libs/quarto.js"');

      // 3. Site-relative allowlisted search.json works; unallowlisted path returns 404
      const searchRes = await fetch(`${relay.url}/s/demo-book/search.json`, {
        headers: { cookie },
      });
      expect(searchRes.status).toBe(200);
      expect(await searchRes.text()).toContain("Preface");

      const blockedRes = await fetch(`${relay.url}/s/demo-book/assets/nope.txt`, {
        headers: { cookie },
      });
      expect(blockedRes.status).toBe(404);

      // 4. Create a branch and load /s/demo-book/b/<branch>/chapters/01-intro.html
      const brRes = await fetch(`${relay.url}/s/demo-book/__prozen/branches`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "review" }),
      });
      expect(brRes.status).toBe(201);
      const brJson = (await brRes.json()) as { branch: { id: string } };
      const brId = brJson.branch.id;

      const brPageRes = await fetch(
        `${relay.url}/s/demo-book/b/${encodeURIComponent(brId)}/chapters/01-intro.html`,
        { headers: { cookie } },
      );
      expect(brPageRes.status).toBe(200);
      const brHtml = await brPageRes.text();
      expect(brHtml).toContain(`<meta name="prozen-branch" content="${brId}" />`);
      expect(brHtml).toContain(`href="/s/demo-book/b/${encodeURIComponent(brId)}/index.html"`);

      // 5. WebSocket handshake returns page-scoped manifest for chapters/01-intro.html
      const ws = new WebSocket(
        `ws://127.0.0.1:${relay.port}/s/demo-book/__prozen/ws?branch=main&page=chapters/01-intro.html&token=edit-tok`,
      );
      try {
        await new Promise<void>((r) => ws.addEventListener("open", () => r()));
        const connected = await new Promise<ServerToClientMessage>((resolve) => {
          ws.addEventListener("message", (ev) => {
            if (typeof ev.data === "string") {
              const parsed = JSON.parse(ev.data) as ServerToClientMessage;
              if (parsed.type === "connected") {
                resolve(parsed);
              }
            }
          });
          ws.send(
            JSON.stringify({
              type: "hello",
              role: "browser",
              crdt: true,
              page: "chapters/01-intro.html",
            }),
          );
        });
        expect(connected.type).toBe("connected");
        if (connected.type === "connected") {
          expect(connected.manifest.pageRoute).toBe("chapters/01-intro.html");
          expect(connected.manifest.rootFile).toBe("chapters/01-intro.qmd");
        }
      } finally {
        ws.close();
      }
    } finally {
      relay.close();
    }
  });
});
