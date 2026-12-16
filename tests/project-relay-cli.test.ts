import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CRDT_MSG_SYNC,
  Y,
  decoding,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encoding,
  getFilesMap,
  syncProtocol,
} from "@prozen/shared";
import {
  collectProjectPass1Assets,
  publishToRelay,
  pullFromRelay,
  updateRelaySession,
} from "../cli/src/relay-client.ts";
import { BunRelayServer } from "../relay/src/bun-server.ts";
import type { RelayClientAssets } from "../relay/src/session-controller.ts";

const DUMMY_CLIENT_ASSETS: RelayClientAssets = {
  clientJs: "// client",
  clientCss: "/* css */",
  katexCss: "/* katex */",
  getKatexFont: () => null,
};

describe("Phase 3.2: CLI relay publish, update, and pull for multi-page Quarto projects", () => {
  test("collectProjectPass1Assets deduplicates shared site_libs and bundles search.json", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "prozen-proj-assets-"));
    const siteDir = join(tmpRoot, "_book");
    try {
      mkdirSync(join(siteDir, "site_libs"), { recursive: true });
      mkdirSync(join(siteDir, "chapters", "01-intro_files"), { recursive: true });

      writeFileSync(join(siteDir, "site_libs", "quarto.js"), "console.log('shared');\n");
      writeFileSync(join(siteDir, "chapters", "01-intro_files", "fig.svg"), "<svg></svg>");
      writeFileSync(join(siteDir, "search.json"), JSON.stringify([{ objectID: "index.html" }]));

      const collected = await collectProjectPass1Assets(
        {
          "index.html":
            '<html><head><script src="site_libs/quarto.js"></script></head><body><a href="chapters/01-intro.html">Ch1</a></body></html>',
          "chapters/01-intro.html":
            '<html><head><script src="../site_libs/quarto.js"></script></head><body><img src="01-intro_files/fig.svg" /></body></html>',
        },
        { siteDir, projectDir: tmpRoot, serveRoot: tmpRoot },
      );

      expect(collected.assets["site_libs/quarto.js"]).toBeDefined();
      expect(collected.assets["chapters/01-intro_files/fig.svg"]).toBeDefined();
      expect(collected.assets["search.json"]).toBeDefined();

      // Deduplicated SHA-256 across all pages
      const uniqueShas = new Set(Object.values(collected.assets).map((a) => a.sha256));
      expect(uniqueShas.size).toBe(3);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("publishToRelay -> remote CRDT chapter edit -> updateRelaySession -> pullFromRelay works end-to-end on a book", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "prozen-book-relay-e2e-"));
    const bookDir = join(tmpRoot, "my-book");
    const siteDir = join(tmpRoot, "rendered-book");
    const configDir = join(tmpRoot, "config");
    const hostSecret = "book-relay-host-secret-12345";

    const relay = new BunRelayServer({
      port: 0,
      auth: { hostSecret },
      clientAssets: DUMMY_CLIENT_ASSETS,
    });

    try {
      mkdirSync(join(bookDir, "chapters"), { recursive: true });
      mkdirSync(join(siteDir, "chapters"), { recursive: true });
      mkdirSync(join(siteDir, "site_libs"), { recursive: true });
      mkdirSync(configDir, { recursive: true });

      writeFileSync(
        join(bookDir, "_quarto.yml"),
        [
          "project:",
          "  type: book",
          "book:",
          "  title: Field Guide",
          "  chapters:",
          "    - index.qmd",
          "    - chapters/01-intro.qmd",
        ].join("\n"),
      );
      writeFileSync(join(bookDir, "index.qmd"), "# Preface\n\nOriginal preface prose.\n");
      writeFileSync(
        join(bookDir, "chapters", "01-intro.qmd"),
        "# Introduction\n\nOriginal chapter one prose.\n",
      );

      writeFileSync(join(siteDir, "site_libs", "quarto.js"), "// quarto lib\n");
      writeFileSync(join(siteDir, "search.json"), JSON.stringify([{ title: "Field Guide" }]));
      writeFileSync(
        join(siteDir, "index.html"),
        '<!doctype html><html><head><script src="site_libs/quarto.js"></script></head><body><main><h1>Preface</h1><a href="chapters/01-intro.html">Next</a></main></body></html>',
      );
      writeFileSync(
        join(siteDir, "chapters", "01-intro.html"),
        '<!doctype html><html><head><script src="../site_libs/quarto.js"></script></head><body><main><h1>Introduction</h1><a href="../index.html">Back</a></main></body></html>',
      );

      // 1. Publish whole book project via directory target + --reuse-site
      const pub = await publishToRelay({
        docPath: bookDir,
        sessionId: "field-guide",
        relay: { relayUrl: relay.url, hostToken: hostSecret },
        reuseSiteDir: siteDir,
        access: { editToken: "book-edit-token", requireToken: true },
        configDir,
      });

      expect(pub.sessionId).toBe("field-guide");
      expect(pub.watchedFiles.sort()).toEqual(["chapters/01-intro.qmd", "index.qmd"]);
      // Shared site_libs/quarto.js + search.json deduplicated
      expect(pub.uploadedAssets).toBe(2);

      // 2. Verify served chapter HTML has cross-page links and allowlisted assets
      const pageRes = await fetch(
        `${relay.url}/s/field-guide/chapters/01-intro.html?token=book-edit-token`,
        { redirect: "manual" },
      );
      expect(pageRes.status).toBe(302);
      const cookie = pageRes.headers.get("set-cookie")!.split(";")[0]!;
      const ch1Html = await (
        await fetch(`${relay.url}/s/field-guide/chapters/01-intro.html`, { headers: { cookie } })
      ).text();
      expect(ch1Html).toContain('href="/s/field-guide/index.html"');
      expect(ch1Html).toContain('src="/s/field-guide/assets/site_libs/quarto.js"');

      // 3. Collaborator connects via WS and edits chapters/01-intro.qmd prose
      const ws = new WebSocket(
        `ws://127.0.0.1:${relay.port}/s/field-guide/__prozen/ws?branch=main&page=chapters/01-intro.html&token=book-edit-token`,
      );
      ws.binaryType = "arraybuffer";
      const ydoc = new Y.Doc();
      try {
        await new Promise<void>((r) => ws.addEventListener("open", () => r()));
        let syncedResolve!: () => void;
        const syncedPromise = new Promise<void>((r) => {
          syncedResolve = r;
        });

        ws.addEventListener("message", (ev) => {
          if (ev.data instanceof ArrayBuffer) {
            const dec = decoding.createDecoder(new Uint8Array(ev.data));
            const msgType = decoding.readVarUint(dec);
            if (msgType === CRDT_MSG_SYNC) {
              const enc = encoding.createEncoder();
              encoding.writeVarUint(enc, CRDT_MSG_SYNC);
              const step = syncProtocol.readSyncMessage(dec, enc, ydoc, "remote");
              if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
              if (step === syncProtocol.messageYjsSyncStep2) syncedResolve();
            }
          }
        });
        ydoc.on("update", (u: Uint8Array, origin: unknown) => {
          if (origin === "remote") return;
          ws.send(encodeSyncUpdateFrame(u));
        });

        ws.send(
          JSON.stringify({
            type: "hello",
            role: "browser",
            crdt: true,
            page: "chapters/01-intro.html",
          }),
        );
        ws.send(encodeSyncStep1Frame(ydoc));
        await syncedPromise;

        const ch1YText = getFilesMap(ydoc).get("chapters/01-intro.qmd")!;
        ydoc.transact(() => {
          ch1YText.insert(ch1YText.length, "Added collaboratively on relay.\n");
        });
        await new Promise((r) => setTimeout(r, 60));
      } finally {
        ws.close();
      }

      // 4. Host refreshes Pass-1 HTML with `updateRelaySession` (assets skipped via cache, collaborator prose preserved)
      writeFileSync(
        join(siteDir, "chapters", "01-intro.html"),
        '<!doctype html><html><head><script src="../site_libs/quarto.js"></script></head><body><main><h1>Introduction (Updated Pass 1)</h1></main></body></html>',
      );
      const upd = await updateRelaySession({
        target: bookDir,
        relay: { relayUrl: relay.url, hostToken: hostSecret },
        reuseSiteDir: siteDir,
        configDir,
      });
      expect(upd.skippedAssets).toBe(2);
      expect(upd.uploadedAssets).toBe(0);

      // 5. Host pulls collaborator edits back into `<bookDir>/chapters/01-intro.qmd`
      const pulled = await pullFromRelay({
        target: bookDir,
        relay: { relayUrl: relay.url, hostToken: hostSecret },
        configDir,
      });
      expect(pulled.changedFiles).toEqual(["chapters/01-intro.qmd"]);
      expect(readFileSync(join(bookDir, "chapters", "01-intro.qmd"), "utf8")).toContain(
        "Added collaboratively on relay.",
      );
    } finally {
      relay.close();
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
