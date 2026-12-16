import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import {
  CRDT_MSG_SYNC,
  type ServerToClientMessage,
  Y,
  decoding,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encoding,
  getFilesMap,
  syncProtocol,
} from "@prozen/shared";
import { readRelayMetaFromDocument } from "../client/src/index.ts";
import { extractManifest } from "../cli/src/manifest.ts";
import { buildProjectShadow, inspectQuartoProject } from "../cli/src/quarto.ts";
import {
  ProzenServer,
  injectClientRuntime,
  type BundledAssets,
  type ProjectPageRuntime,
} from "../cli/src/server.ts";

const DUMMY_ASSETS: BundledAssets = {
  clientJs: "// client.js",
  clientCss: "/* client.css */",
  katexCss: "/* katex.css */",
  getKatexFont: () => null,
};

function makeWsClient(url: string) {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const jsonQueue: ServerToClientMessage[] = [];
  const ydoc = new Y.Doc();
  let synced = false;
  const syncWaiters: Array<() => void> = [];
  const msgWaiters: Array<(m: ServerToClientMessage) => void> = [];

  const openPromise = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("WS error")));
  });

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") {
      const msg = JSON.parse(ev.data) as ServerToClientMessage;
      const waiter = msgWaiters.shift();
      if (waiter) waiter(msg);
      else jsonQueue.push(msg);
    } else if (ev.data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(ev.data);
      const dec = decoding.createDecoder(bytes);
      const msgType = decoding.readVarUint(dec);
      if (msgType === CRDT_MSG_SYNC) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, CRDT_MSG_SYNC);
        const step = syncProtocol.readSyncMessage(dec, enc, ydoc, "remote");
        if (encoding.length(enc) > 1) {
          ws.send(encoding.toUint8Array(enc));
        }
        if (step === syncProtocol.messageYjsSyncStep2) {
          synced = true;
          while (syncWaiters.length) syncWaiters.shift()!();
        }
      }
    }
  });

  ydoc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin === "remote") return;
    ws.send(encodeSyncUpdateFrame(u));
  });

  return {
    ws,
    ydoc,
    openPromise,
    nextJson: () =>
      new Promise<ServerToClientMessage>((resolve) => {
        if (jsonQueue.length > 0) resolve(jsonQueue.shift()!);
        else msgWaiters.push(resolve);
      }),
    waitSynced: () =>
      synced
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            syncWaiters.push(resolve);
          }),
    close: () => ws.close(),
  };
}

describe("Phase 1.3: Multi-route ProzenServer and page-aware client MVP", () => {
  test("injectClientRuntime preserves site-internal ../ links while rewriting repo-external ../ links", () => {
    const html =
      '<!doctype html><html><head><script src="../site_libs/quarto.js"></script></head>' +
      '<body><a href="../index.html">Home</a><img src="../../shared-assets/fig.png" /></body></html>';

    const repoRoot = "/tmp/repo";
    const projectDir = "/tmp/repo/book";
    const pageDocDir = "/tmp/repo/book/chapters";

    const injected = injectClientRuntime(html, pageDocDir, repoRoot, {
      pageRoute: "chapters/01-intro.html",
      projectDir,
    });

    expect(injected).toContain('<meta name="prozen-page" content="chapters/01-intro.html" />');
    // Site-internal relative paths stay untouched so browser resolves them natively
    expect(injected).toContain('src="../site_libs/quarto.js"');
    expect(injected).toContain('href="../index.html"');
    // Repo-external path outside projectDir is rewritten to /__prozen/repo/...
    expect(injected).toContain('src="/__prozen/repo/shared-assets/fig.png"');

    // Verify client meta parser reads prozen-page accurately
    const win = new Window();
    win.document.write(injected);
    const meta = readRelayMetaFromDocument(win.document as unknown as Document);
    expect(meta.pageRoute).toBe("chapters/01-intro.html");
    expect(meta.mode).toBe("local");
    win.close();
  });

  test("ProzenServer serves multiple routes, clean directory URLs, site_libs, and shares one Y.Doc across pages", async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "prozen-multipagesrv-"));
    const bookDir = join(tmpRoot, "book");
    const siteDir = join(tmpRoot, "site");

    try {
      mkdirSync(join(bookDir, "chapters"), { recursive: true });
      mkdirSync(join(bookDir, "posts", "first"), { recursive: true });
      mkdirSync(join(bookDir, "_includes"), { recursive: true });
      mkdirSync(join(siteDir, "site_libs"), { recursive: true });

      writeFileSync(
        join(bookDir, "_quarto.yml"),
        "project:\n  type: website\nwebsite:\n  title: Multi-Page Test\n",
      );
      writeFileSync(
        join(bookDir, "index.qmd"),
        "---\ntitle: Home\n---\n\nHome prose.\n\n{{< include /_includes/shared.qmd >}}\n",
      );
      writeFileSync(
        join(bookDir, "chapters", "01-intro.qmd"),
        "---\ntitle: Intro\n---\n\nIntro prose.\n\n{{< include /_includes/shared.qmd >}}\n",
      );
      writeFileSync(
        join(bookDir, "posts", "first", "index.qmd"),
        "---\ntitle: First Post\n---\n\nPost prose.\n",
      );
      writeFileSync(join(bookDir, "_includes", "shared.qmd"), "Shared line.\n");
      writeFileSync(join(siteDir, "site_libs", "quarto.js"), "console.log('quarto');\n");

      const project = inspectQuartoProject(bookDir, { skipQuartoCli: true })!;
      const projectShadow = buildProjectShadow(project);

      const makePageHtml = (title: string, body: string) =>
        `<!doctype html><html><head><title>${title}</title></head><body><main>${body}</main></body></html>`;

      const pages: Record<string, ProjectPageRuntime> = {};
      for (const route of projectShadow.pageOrder) {
        const entry = projectShadow.pages[route]!;
        const htmlContent = makePageHtml(entry.title ?? route, `Page ${route}`);
        const manifest = extractManifest(entry.shadow, htmlContent, null);
        manifest.docDir = bookDir;
        manifest.projectType = "website";
        manifest.pageRoute = route;
        manifest.pages = projectShadow.pageRoutes;
        pages[route] = { route, sourceFile: entry.sourceFile, htmlContent, manifest };
      }

      const defaultPage = pages["index.html"]!;
      let lastResyncReq: { page?: string; fullProject?: boolean } | undefined;

      const server = new ProzenServer({
        port: 0,
        htmlContent: defaultPage.htmlContent,
        manifest: defaultPage.manifest,
        pages,
        defaultRoute: "index.html",
        siteDir,
        serveRoot: tmpRoot,
        watchedFiles: projectShadow.watchedFiles,
        watchedQmdFiles: projectShadow.watchedQmdFiles,
        watchedBibFiles: projectShadow.watchedBibFiles,
        assets: DUMMY_ASSETS,
        enableWatcher: false,
        diskWriteDebounceMs: 25,
        onResync: async (req) => {
          lastResyncReq = req;
          const targetRoute = req?.page ?? "index.html";
          const nextPages = { ...pages };
          nextPages[targetRoute] = {
            ...nextPages[targetRoute]!,
            htmlContent: makePageHtml("Updated", `Resynced ${targetRoute}`),
          };
          return {
            htmlContent: nextPages["index.html"]!.htmlContent,
            manifest: nextPages["index.html"]!.manifest,
            pages: nextPages,
            defaultRoute: "index.html",
            siteDir,
            serveRoot: tmpRoot,
            watchedFiles: projectShadow.watchedFiles,
            watchedQmdFiles: projectShadow.watchedQmdFiles,
            watchedBibFiles: projectShadow.watchedBibFiles,
            resyncedPage: req?.fullProject ? undefined : targetRoute,
          };
        },
      });

      try {
        // 1. Root, nested route, clean directory route, and site_libs all serve cleanly
        const homeRes = await fetch(`${server.url}/`);
        expect(homeRes.status).toBe(200);
        const homeHtml = await homeRes.text();
        expect(homeHtml).toContain("Page index.html");
        expect(homeHtml).toContain('<meta name="prozen-page" content="index.html" />');

        const ch1Res = await fetch(`${server.url}/chapters/01-intro.html`);
        expect(ch1Res.status).toBe(200);
        const ch1Html = await ch1Res.text();
        expect(ch1Html).toContain("Page chapters/01-intro.html");
        expect(ch1Html).toContain('<meta name="prozen-page" content="chapters/01-intro.html" />');

        const postCleanRes = await fetch(`${server.url}/posts/first/`);
        expect(postCleanRes.status).toBe(200);
        expect(await postCleanRes.text()).toContain("Page posts/first/index.html");

        const libRes = await fetch(`${server.url}/site_libs/quarto.js`);
        expect(libRes.status).toBe(200);
        expect(await libRes.text()).toContain("console.log('quarto')");

        // 2. Two WS browser clients on different pages receive page-scoped manifests & share one Y.Doc
        const clientA = makeWsClient(`ws://127.0.0.1:${server.port}/__prozen/ws?page=index.html`);
        const clientB = makeWsClient(
          `ws://127.0.0.1:${server.port}/__prozen/ws?page=chapters/01-intro.html`,
        );
        await Promise.all([clientA.openPromise, clientB.openPromise]);

        clientA.ws.send(
          JSON.stringify({ type: "hello", role: "browser", crdt: true, page: "index.html" }),
        );
        clientB.ws.send(
          JSON.stringify({
            type: "hello",
            role: "browser",
            crdt: true,
            page: "chapters/01-intro.html",
          }),
        );

        const connA = await clientA.nextJson();
        const connB = await clientB.nextJson();
        expect(connA.type).toBe("connected");
        expect(connB.type).toBe("connected");
        if (connA.type === "connected" && connB.type === "connected") {
          expect(connA.manifest.pageRoute).toBe("index.html");
          expect(connB.manifest.pageRoute).toBe("chapters/01-intro.html");
          expect(connA.manifest.pages?.length).toBe(3);
          expect(Object.keys(connA.manifest.regions).sort()).toEqual([
            "_includes/shared.qmd",
            "index.qmd",
          ]);
          expect(Object.keys(connB.manifest.regions).sort()).toEqual([
            "_includes/shared.qmd",
            "chapters/01-intro.qmd",
          ]);
        }

        clientA.ws.send(encodeSyncStep1Frame(clientA.ydoc));
        clientB.ws.send(encodeSyncStep1Frame(clientB.ydoc));
        await Promise.all([clientA.waitSynced(), clientB.waitSynced()]);

        // Edit shared include from Client A -> Client B receives it AND disk updates
        const sharedA = getFilesMap(clientA.ydoc).get("_includes/shared.qmd")!;
        clientA.ydoc.transact(() => {
          sharedA.insert(sharedA.length, "Edited from index.\n");
        });

        await new Promise((r) => setTimeout(r, 80));
        expect(getFilesMap(clientB.ydoc).get("_includes/shared.qmd")?.toString()).toContain(
          "Edited from index.",
        );
        expect(readFileSync(join(bookDir, "_includes", "shared.qmd"), "utf8")).toContain(
          "Edited from index.",
        );

        // 3. Single-page resync request from Client B passes page route and emits page-tagged sync_complete
        clientB.ws.send(JSON.stringify({ type: "resync_request", page: "chapters/01-intro.html" }));
        const sA1 = await clientA.nextJson();
        const sB1 = await clientB.nextJson();
        expect(sA1.type).toBe("sync_started");
        expect(sB1.type).toBe("sync_started");
        const sA2 = await clientA.nextJson();
        const sB2 = await clientB.nextJson();
        expect(lastResyncReq?.page).toBe("chapters/01-intro.html");
        expect(sA2.type).toBe("sync_complete");
        expect(sB2.type).toBe("sync_complete");
        if (sB2.type === "sync_complete") {
          expect(sB2.page).toBe("chapters/01-intro.html");
          expect(sB2.manifest.pageRoute).toBe("chapters/01-intro.html");
        }

        const updatedCh1 = await (await fetch(`${server.url}/chapters/01-intro.html`)).text();
        expect(updatedCh1).toContain("Resynced chapters/01-intro.html");

        clientA.close();
        clientB.close();
      } finally {
        server.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
