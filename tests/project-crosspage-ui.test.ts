import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import {
  MANIFEST_VERSION,
  type PreviewManifest,
  type ServerToClientMessage,
  Y,
  addAnchoredComment,
  getOrCreateFileText,
} from "@prozen/shared";
import { ProzenCommentsPanel } from "../client/src/comments-ui.ts";
import { ProzenClient } from "../client/src/index.ts";
import { extractProjectManifests } from "../cli/src/manifest.ts";
import { buildProjectShadow, inspectQuartoProject } from "../cli/src/quarto.ts";
import { ProzenServer, type BundledAssets, type ProjectPageRuntime } from "../cli/src/server.ts";

const DUMMY_ASSETS: BundledAssets = {
  clientJs: "// client.js",
  clientCss: "/* client.css */",
  katexCss: "/* katex.css */",
  getKatexFont: () => null,
};

function withDom(html: string, fn: (win: Window) => void): void {
  const win = new Window({ url: "http://127.0.0.1:4343/chapters/01-intro.html" });
  win.document.write(html);
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNode = globalThis.Node;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  try {
    (globalThis as unknown as Record<string, unknown>).window = win;
    (globalThis as unknown as Record<string, unknown>).document = win.document;
    (globalThis as unknown as Record<string, unknown>).Node = win.Node;
    (globalThis as unknown as Record<string, unknown>).HTMLElement = win.HTMLElement;
    (globalThis as unknown as Record<string, unknown>).requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    };
    (globalThis as unknown as Record<string, unknown>).cancelAnimationFrame = () => {};
    fn(win);
  } finally {
    (globalThis as unknown as Record<string, unknown>).window = prevWindow;
    (globalThis as unknown as Record<string, unknown>).document = prevDocument;
    (globalThis as unknown as Record<string, unknown>).Node = prevNode;
    (globalThis as unknown as Record<string, unknown>).HTMLElement = prevHTMLElement;
    (globalThis as unknown as Record<string, unknown>).requestAnimationFrame = prevRAF;
    (globalThis as unknown as Record<string, unknown>).cancelAnimationFrame = prevCAF;
    win.close();
  }
}

describe("Phase 2.2: Editor follow-navigation and cross-page comments UI", () => {
  test("ProzenServer sends navigate to browsers on other pages and scroll_to to browsers on the active page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prozen-follow-"));
    try {
      mkdirSync(join(dir, "chapters"), { recursive: true });
      writeFileSync(
        join(dir, "_quarto.yml"),
        "project:\n  type: book\nbook:\n  chapters:\n    - index.qmd\n    - chapters/02-methods.qmd\n",
      );
      writeFileSync(join(dir, "index.qmd"), "# Preface\n\nIntro text.\n");
      writeFileSync(join(dir, "chapters", "02-methods.qmd"), "# Methods\n\nDetails line.\n");

      const project = inspectQuartoProject(dir, { skipQuartoCli: true })!;
      const shadow = buildProjectShadow(project);
      const pagesHtml = {
        "index.html": "<html><body><main>Preface</main></body></html>",
        "chapters/02-methods.html": "<html><body><main>Methods</main></body></html>",
      };
      const manifests = extractProjectManifests(shadow, pagesHtml);
      const pages: Record<string, ProjectPageRuntime> = {
        "index.html": {
          route: "index.html",
          sourceFile: "index.qmd",
          htmlContent: pagesHtml["index.html"],
          manifest: manifests["index.html"]!,
        },
        "chapters/02-methods.html": {
          route: "chapters/02-methods.html",
          sourceFile: "chapters/02-methods.qmd",
          htmlContent: pagesHtml["chapters/02-methods.html"],
          manifest: manifests["chapters/02-methods.html"]!,
        },
      };

      const server = new ProzenServer({
        port: 0,
        htmlContent: pagesHtml["index.html"],
        manifest: manifests["index.html"]!,
        pages,
        defaultRoute: "index.html",
        watchedFiles: shadow.watchedFiles,
        watchedQmdFiles: shadow.watchedQmdFiles,
        watchedBibFiles: shadow.watchedBibFiles,
        assets: DUMMY_ASSETS,
        enableWatcher: false,
        onResync: async () => ({
          htmlContent: pagesHtml["index.html"],
          manifest: manifests["index.html"]!,
          pages,
          watchedFiles: shadow.watchedFiles,
          watchedQmdFiles: shadow.watchedQmdFiles,
          watchedBibFiles: shadow.watchedBibFiles,
        }),
      });

      const msgsIndex: ServerToClientMessage[] = [];
      const msgsCh2: ServerToClientMessage[] = [];
      const wsIndex = new WebSocket(`ws://127.0.0.1:${server.port}/__prozen/ws?page=index.html`);
      const wsCh2 = new WebSocket(
        `ws://127.0.0.1:${server.port}/__prozen/ws?page=chapters/02-methods.html`,
      );
      const wsEditor = new WebSocket(`ws://127.0.0.1:${server.port}/__prozen/ws`);

      try {
        await Promise.all([
          new Promise<void>((r) => wsIndex.addEventListener("open", () => r())),
          new Promise<void>((r) => wsCh2.addEventListener("open", () => r())),
          new Promise<void>((r) => wsEditor.addEventListener("open", () => r())),
        ]);
        wsIndex.addEventListener("message", (ev) => {
          if (typeof ev.data === "string") msgsIndex.push(JSON.parse(ev.data) as ServerToClientMessage);
        });
        wsCh2.addEventListener("message", (ev) => {
          if (typeof ev.data === "string") msgsCh2.push(JSON.parse(ev.data) as ServerToClientMessage);
        });

        wsIndex.send(JSON.stringify({ type: "hello", role: "browser", crdt: true, page: "index.html" }));
        wsCh2.send(
          JSON.stringify({ type: "hello", role: "browser", crdt: true, page: "chapters/02-methods.html" }),
        );
        wsEditor.send(JSON.stringify({ type: "hello", role: "editor", editor: "nvim" }));
        await new Promise((r) => setTimeout(r, 40));

        // Editor moves cursor into chapters/02-methods.qmd
        wsEditor.send(
          JSON.stringify({
            type: "cursor_move",
            file: join(dir, "chapters", "02-methods.qmd"),
            line: 3,
          }),
        );
        await new Promise((r) => setTimeout(r, 50));

        const navMsg = msgsIndex.find((m) => m.type === "navigate");
        expect(navMsg).toEqual({
          type: "navigate",
          route: "chapters/02-methods.html",
          file: "chapters/02-methods.qmd",
          line: 3,
        });

        const scrollMsg = msgsCh2.find((m) => m.type === "scroll_to");
        expect(scrollMsg).toEqual({
          type: "scroll_to",
          file: "chapters/02-methods.qmd",
          line: 3,
        });
      } finally {
        wsIndex.close();
        wsCh2.close();
        wsEditor.close();
        server.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ProzenCommentsPanel filters between 'This page' and 'All pages' and jumps across chapters", () => {
    withDom("<!doctype html><html><body><main><p>Ch1 text</p></main></body></html>", () => {
      const doc = new Y.Doc();
      getOrCreateFileText(doc, "chapters/01-intro.qmd", "Intro text in chapter one.\n");
      getOrCreateFileText(doc, "chapters/02-methods.qmd", "Methods text in chapter two.\n");

      const author = { name: "Alice", color: "#2563eb" };
      addAnchoredComment(doc, {
        file: "chapters/01-intro.qmd",
        startOffset: 0,
        endOffset: 10,
        exactQuote: "Intro text",
        author,
        body: "Comment on chapter 1",
      });
      addAnchoredComment(doc, {
        file: "chapters/02-methods.qmd",
        startOffset: 0,
        endOffset: 12,
        exactQuote: "Methods text",
        author,
        body: "Comment on chapter 2",
      });

      const jumped: Array<{ file: string; line: number }> = [];
      const panel = new ProzenCommentsPanel({
        doc,
        canComment: true,
        getUser: () => author,
        getActivePageFiles: () => new Set(["chapters/01-intro.qmd"]),
        onJumpToFileLine: (file, line) => jumped.push({ file, line }),
      });

      panel.setMultiPage(true);

      // Default scope is "This page" -> only Chapter 1 comment shown
      const cardsPage = panel.drawerEl.querySelectorAll(".prozen-comment-card");
      expect(cardsPage.length).toBe(1);
      expect(cardsPage[0]!.textContent).toContain("Comment on chapter 1");

      // Switch to "All pages" -> both Chapter 1 and Chapter 2 comments shown
      const allBtn = panel.drawerEl.querySelector<HTMLButtonElement>('[data-scope="all"]')!;
      allBtn.click();
      const cardsAll = panel.drawerEl.querySelectorAll(".prozen-comment-card");
      expect(cardsAll.length).toBe(2);

      // Clicking Chapter 2 comment quote triggers cross-page jump
      const ch2Quote = Array.from(
        panel.drawerEl.querySelectorAll<HTMLElement>(".prozen-comment-quote-btn"),
      ).find((el) => el.textContent?.includes("Methods text"));
      expect(ch2Quote).toBeDefined();
      ch2Quote!.click();
      expect(jumped).toEqual([{ file: "chapters/02-methods.qmd", line: 1 }]);

      panel.destroy();
    });
  });

  test("ProzenClient separates Re-sync Page and Re-sync Book/Site buttons in multi-page mode and highlights configDirty", () => {
    withDom(
      '<!doctype html><html><head><meta name="prozen-page" content="chapters/01-intro.html" /></head><body><main><p>Ch1</p></main></body></html>',
      (win) => {
        const sentPayloads: Array<{ url: string; body?: string }> = [];
        const prevFetch = globalThis.fetch;
        (globalThis as unknown as { fetch: unknown }).fetch = (
          url: string,
          init?: { body?: string },
        ) => {
          sentPayloads.push({ url, body: init?.body });
          return Promise.resolve(new Response(JSON.stringify({ ok: true })));
        };

        try {
          const client = new ProzenClient({ autoConnect: false });
          const doc = win.document as unknown as Document;

          const resyncBtn = doc.querySelector<HTMLButtonElement>(".prozen-resync-btn")!;
          const resyncProjectBtn = doc.querySelector<HTMLButtonElement>(
            ".prozen-resync-project-btn",
          )!;
          const renderBtn = doc.querySelector<HTMLButtonElement>(".prozen-render-btn")!;

          // Before multi-page manifest arrives, single-doc controls apply
          expect(resyncProjectBtn.style.display).toBe("none");
          expect(resyncBtn.textContent).toBe("Re-sync");

          const bookManifest: PreviewManifest = {
            version: MANIFEST_VERSION,
            rootFile: "chapters/01-intro.qmd",
            projectDir: "/tmp/book",
            docDir: "/tmp/book",
            renderedAt: "2026-12-16T00:00:00.000Z",
            projectType: "book",
            pageRoute: "chapters/01-intro.html",
            pages: [
              { route: "index.html", sourceFile: "index.qmd", files: ["index.qmd"] },
              {
                route: "chapters/01-intro.html",
                sourceFile: "chapters/01-intro.qmd",
                files: ["chapters/01-intro.qmd"],
              },
            ],
            watchedFiles: ["index.qmd", "chapters/01-intro.qmd"],
            regions: {},
            cells: {},
            inlines: {},
            xrefs: {},
            citations: {},
          };

          client.handleMessage({
            type: "connected",
            manifest: bookManifest,
            syncing: false,
            rendering: false,
            editors: [],
            browserEdit: true,
            crdt: false,
          });
          // Mark buttons enabled as if connected
          resyncBtn.disabled = false;
          resyncProjectBtn.disabled = false;

          expect(resyncBtn.textContent).toBe("Re-sync Page");
          expect(resyncProjectBtn.style.display).toBe("");
          expect(resyncProjectBtn.textContent).toBe("Re-sync Book");
          expect(renderBtn.textContent).toBe("Render Book");
          expect(resyncProjectBtn.classList.contains("warn")).toBe(false);

          // Clicking Re-sync Page sends page-scoped request (not fullProject)
          resyncBtn.click();
          expect(sentPayloads.length).toBe(1);
          expect(JSON.parse(sentPayloads[0]!.body!)).toEqual({
            page: "chapters/01-intro.html",
          });

          // Clicking Re-sync Book sends fullProject: true
          resyncProjectBtn.click();
          expect(sentPayloads.length).toBe(2);
          expect(JSON.parse(sentPayloads[1]!.body!)).toEqual({
            fullProject: true,
          });

          // Receiving project_config_changed highlights Re-sync Book with .warn
          client.handleMessage({ type: "project_config_changed", file: "_quarto.yml" });
          expect(resyncProjectBtn.classList.contains("warn")).toBe(true);
        } finally {
          (globalThis as unknown as { fetch: unknown }).fetch = prevFetch;
        }
      },
    );
  });
});
