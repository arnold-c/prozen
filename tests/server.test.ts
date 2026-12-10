import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ServerToClientMessage } from "@prozen/shared";
import { getBundledAssets } from "../cli/src/assets.ts";
import {
  findSessionForFile,
  registerSession,
  unregisterSession,
} from "../cli/src/lockfile.ts";
import { extractManifest } from "../cli/src/manifest.ts";
import { buildShadowDocument } from "../cli/src/quarto.ts";
import { ProzenServer } from "../cli/src/server.ts";

const fixtureSrc = resolve(import.meta.dir, "../fixtures/basic-paper");

function waitForMessage(
  ws: WebSocket,
  predicate: (msg: ServerToClientMessage) => boolean,
  timeoutMs = 3000,
): Promise<ServerToClientMessage> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WebSocket message"));
    }, timeoutMs);

    const onMsg = (ev: MessageEvent) => {
      const parsed = JSON.parse(String(ev.data)) as ServerToClientMessage;
      if (predicate(parsed)) {
        cleanup();
        resolvePromise(parsed);
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener("message", onMsg);
    };

    ws.addEventListener("message", onMsg);
  });
}

describe("ProzenServer + Watcher + Lockfile end-to-end", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  test("serves injected HTML, bundled assets, WS/HTTP live patches, single-flight resync, file watcher, and lockfile", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "prozen-e2e-"));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));

    const paperDir = join(workDir, "paper");
    cpSync(fixtureSrc, paperDir, { recursive: true });
    const rootQmd = join(paperDir, "paper.qmd");
    const introQmd = join(paperDir, "sections", "_intro.qmd");
    const customCss = join(paperDir, "custom.css");

    // Simulate a relocated Pass-1 `_files/` asset in tmp cacheDir (`--cache-loc tmp`)
    const cacheDir = join(workDir, "prozen-cache-test");
    const fakeFilesDir = join(cacheDir, "prozen-shadow-paper_files");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(fakeFilesDir, { recursive: true });
    writeFileSync(join(fakeFilesDir, "theme.css"), "/* cached theme */");

    // Simulate a Julia-generated PNG and WASM/CSV assets living above/in `paperDir`
    const pipelinesDir = join(workDir, "pipelines", "default");
    mkdirSync(pipelinesDir, { recursive: true });
    writeFileSync(join(pipelinesDir, "cases.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(paperDir, "duckdb.wasm"), new Uint8Array([0x00, 0x61, 0x73, 0x6d]));
    writeFileSync(join(paperDir, "data.csv"), "x,y\n1,2\n");

    const shadow = buildShadowDocument(rootQmd);
    const pass1Html = `<!doctype html><html><head><link rel="stylesheet" href="custom.css"/></head><body><main>Hello Pass 1 <img src="../pipelines/default/cases.png" /></main></body></html>`;
    const manifest = extractManifest(shadow, pass1Html, null);

    let resyncCalls = 0;
    let fullRenderCalls = 0;
    const server = new ProzenServer({
      port: 0,
      htmlContent: pass1Html,
      manifest,
      cacheDir,
      serveRoot: workDir,
      watchedFiles: shadow.watchedFiles,
      watchedQmdFiles: shadow.watchedQmdFiles,
      watchedBibFiles: shadow.watchedBibFiles,
      assets: getBundledAssets(),
      onFullRender: async () => {
        fullRenderCalls++;
        await Bun.sleep(20);
        return { durationMs: 20 };
      },
      onResync: async () => {
        resyncCalls++;
        await Bun.sleep(60);
        return {
          htmlContent: pass1Html.replace("Hello Pass 1", `Hello Pass 1 (sync #${resyncCalls})`),
          manifest,
          watchedFiles: shadow.watchedFiles,
          watchedQmdFiles: shadow.watchedQmdFiles,
          watchedBibFiles: shadow.watchedBibFiles,
        };
      },
    });
    cleanups.push(() => server.close());

    // 1. Lockfile discovery test
    const lockPath = join(workDir, "sessions.json");
    registerSession(
      {
        port: server.port,
        pid: process.pid,
        rootFile: rootQmd,
        docDir: shadow.docDir,
        projectDir: shadow.projectDir,
        watchedFiles: shadow.watchedFiles,
        startedAt: new Date().toISOString(),
      },
      lockPath,
    );
    const found = findSessionForFile(introQmd, lockPath);
    expect(found?.port).toBe(server.port);
    unregisterSession(rootQmd, lockPath);
    expect(findSessionForFile(introQmd, lockPath)).toBeNull();

    // 2. HTTP root injection & bundled assets
    const rootRes = await fetch(`${server.url}/`);
    expect(rootRes.status).toBe(200);
    const rootHtml = await rootRes.text();
    expect(rootHtml).toContain("/__prozen/client.js");
    expect(rootHtml).toContain("/__prozen/client.css");
    expect(rootHtml).toContain("/__prozen/katex/katex.min.css");

    // Visiting `/<rootBase>.html` directly also serves the live injected Prozen runtime
    // (never a raw uninjected static `.html` file from disk)
    writeFileSync(join(paperDir, "paper.html"), "<!doctype html><html><body>RAW STATIC</body></html>");
    const namedHtmlRes = await fetch(`${server.url}/paper.html`);
    expect(namedHtmlRes.status).toBe(200);
    const namedHtml = await namedHtmlRes.text();
    expect(namedHtml).toContain("/__prozen/client.js");
    expect(namedHtml).not.toContain("RAW STATIC");

    const jsRes = await fetch(`${server.url}/__prozen/client.js`);
    expect(jsRes.status).toBe(200);
    expect((await jsRes.text()).length).toBeGreaterThan(50_000);

    const katexFontRes = await fetch(`${server.url}/__prozen/katex/fonts/KaTeX_Main-Regular.woff2`);
    expect(katexFontRes.status).toBe(200);
    expect((await katexFontRes.arrayBuffer()).byteLength).toBeGreaterThan(1000);

    // Relocated tmp cacheDir serves Pass-1 `_files/` assets cleanly
    const cachedAssetRes = await fetch(`${server.url}/prozen-shadow-paper_files/theme.css`);
    expect(cachedAssetRes.status).toBe(200);
    expect(await cachedAssetRes.text()).toBe("/* cached theme */");

    // Parent-relative PNG paths above docDir/projectDir are rewritten to `/__prozen/repo/...` and served
    expect(rootHtml).toContain('src="/__prozen/repo/pipelines/default/cases.png"');
    const pngRes = await fetch(`${server.url}/__prozen/repo/pipelines/default/cases.png`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect((await pngRes.arrayBuffer()).byteLength).toBe(4);

    // WASM & CSV MIME types (used by OJS FileAttachment, DuckDB-WASM, WebR, Pyodide)
    const wasmRes = await fetch(`${server.url}/duckdb.wasm`);
    expect(wasmRes.status).toBe(200);
    expect(wasmRes.headers.get("content-type")).toBe("application/wasm");
    const csvRes = await fetch(`${server.url}/data.csv`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toBe("text/csv; charset=utf-8");

    // 3. Path traversal blocked (encoded slash prevents client URL normalization)
    const traversalRes = await fetch(`${server.url}/..%2f..%2f..%2f..%2fetc%2fpasswd`);
    expect(traversalRes.status).toBe(403);

    // 4. WebSocket browser + editor live buffer streaming
    const browserWs = new WebSocket(`ws://127.0.0.1:${server.port}/__prozen/ws`);
    cleanups.push(() => browserWs.close());

    const connectedPromise = waitForMessage(browserWs, (m) => m.type === "connected");
    await new Promise<void>((r) => browserWs.addEventListener("open", () => r()));
    browserWs.send(JSON.stringify({ type: "hello", role: "browser" }));
    const connectedMsg = await connectedPromise;
    expect(connectedMsg.type).toBe("connected");

    // HTTP POST /api/buffer delivers patch_file to browser
    const patchPromise = waitForMessage(browserWs, (m) => m.type === "patch_file");
    const bufRes = await fetch(`${server.url}/api/buffer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file: introQmd, content: "## Live Edit\nHello!", cursorLine: 2 }),
    });
    expect(bufRes.status).toBe(200);
    const patchMsg = await patchPromise;
    expect(patchMsg.type).toBe("patch_file");
    if (patchMsg.type === "patch_file") {
      expect(patchMsg.file).toBe("sections/_intro.qmd");
      expect(patchMsg.content).toContain("Live Edit");
      expect(patchMsg.cursorLine).toBe(2);
    }

    // 5. File watcher detects CSS and QMD disk edits
    const cssReloadPromise = waitForMessage(browserWs, (m) => m.type === "css_reload");
    writeFileSync(customCss, "body { line-height: 1.8; }\n");
    const cssMsg = await cssReloadPromise;
    expect(cssMsg.type).toBe("css_reload");

    const diskPatchPromise = waitForMessage(
      browserWs,
      (m) => m.type === "patch_file" && m.source === "watcher",
    );
    writeFileSync(introQmd, "## Disk Save\nSaved from Zed.\n");
    const diskMsg = await diskPatchPromise;
    expect(diskMsg.type).toBe("patch_file");

    // 6. Single-flight /api/resync
    const syncDonePromise = waitForMessage(browserWs, (m) => m.type === "sync_complete");
    await Promise.all([
      fetch(`${server.url}/api/resync`, { method: "POST" }),
      fetch(`${server.url}/api/resync`, { method: "POST" }),
    ]);
    await syncDonePromise;
    expect(resyncCalls).toBeGreaterThanOrEqual(1);

    // 7. Full render trigger via WS & HTTP /api/render
    const renderDonePromise = waitForMessage(browserWs, (m) => m.type === "render_complete");
    const renderRes = await fetch(`${server.url}/api/render`, { method: "POST" });
    expect(renderRes.status).toBe(200);
    await renderDonePromise;
    expect(fullRenderCalls).toBe(1);
  });
});
