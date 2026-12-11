import { afterEach, describe, expect, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import {
  type PreviewManifest,
  type RelayHistoryPayload,
  type RelayRevisionDetail,
  MANIFEST_VERSION,
  Y,
  getOrCreateFileText,
  listAnchoredComments,
} from "@prozen/shared";
import { ProzenCommentsPanel, lineRangeToOffsets, offsetToLine } from "../client/src/comments-ui.ts";
import { ProzenHistoryPanel } from "../client/src/history-ui.ts";

// Prevent client/src/index.ts from auto-booting when imported under tests
(globalThis as { __PROZEN_NO_AUTOBOOT__?: boolean }).__PROZEN_NO_AUTOBOOT__ = true;
const { ProzenClient, readRelayMetaFromDocument } = await import("../client/src/index.ts");

let activeWin: HappyWindow | null = null;

function installDom(html: string): HappyWindow {
  const win = new HappyWindow({ url: "https://relay.example.com/s/paper-demo?branch=main" });
  win.document.write(html);
  win.document.close();
  (globalThis as unknown as Record<string, unknown>).window = win;
  (globalThis as unknown as Record<string, unknown>).document = win.document;
  (globalThis as unknown as Record<string, unknown>).HTMLElement = win.HTMLElement;
  (globalThis as unknown as Record<string, unknown>).Element = win.Element;
  (globalThis as unknown as Record<string, unknown>).Node = win.Node;
  (globalThis as unknown as Record<string, unknown>).localStorage = win.localStorage;
  (globalThis as unknown as Record<string, unknown>).sessionStorage = win.sessionStorage;
  (globalThis as unknown as Record<string, unknown>).location = win.location;
  activeWin = win;
  return win;
}

afterEach(() => {
  activeWin?.close();
  activeWin = null;
});

describe("Slice 6: Browser History, Branching, Comments, and Relay Capability Gating UI", () => {
  test("ProzenHistoryPanel renders revision tree, unified diff, preview banner, checkpoint, rollback, and branching", async () => {
    installDom("<!doctype html><html><head></head><body><main><p>Doc</p></main></body></html>");

    const historyPayload: RelayHistoryPayload = {
      sessionId: "paper-demo",
      rootFile: "paper.qmd",
      branches: [
        {
          id: "main",
          name: "main",
          baseRevisionId: "rev_0",
          headRevisionId: "rev_1",
          pass1VersionId: "p1_1",
          createdBy: "host@lab.org",
          createdAt: "2026-12-11T00:00:00Z",
          status: "active",
        },
        {
          id: "alt-draft",
          name: "Alt Draft",
          baseRevisionId: "rev_0",
          headRevisionId: "rev_2",
          pass1VersionId: "p1_1",
          createdBy: "bob@uni.edu",
          createdAt: "2026-12-11T00:05:00Z",
          status: "active",
        },
      ],
      revisions: [
        {
          id: "rev_0",
          parentId: null,
          branchId: "main",
          pass1VersionId: "p1_1",
          kind: "publish",
          authors: ["host@lab.org"],
          message: "Initial publish",
          stats: { filesChanged: 1, linesAdded: 4, linesRemoved: 0 },
          restoredFrom: null,
          createdAt: "2026-12-11T00:00:00Z",
        },
        {
          id: "rev_1",
          parentId: "rev_0",
          branchId: "main",
          pass1VersionId: "p1_1",
          kind: "named",
          authors: ["alice@uni.edu"],
          message: "Polished abstract",
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 1 },
          restoredFrom: null,
          createdAt: "2026-12-11T00:03:00Z",
        },
        {
          id: "rev_2",
          parentId: "rev_0",
          branchId: "alt-draft",
          pass1VersionId: "p1_1",
          kind: "branch",
          authors: ["bob@uni.edu"],
          message: "Branched off rev_0",
          stats: { filesChanged: 0, linesAdded: 0, linesRemoved: 0 },
          restoredFrom: null,
          createdAt: "2026-12-11T00:05:00Z",
        },
      ],
    };

    const detailPayload: RelayRevisionDetail = {
      revision: historyPayload.revisions[1]!,
      files: { "paper.qmd": "# Title\n\nPolished abstract prose.\n" },
      diffs: [
        {
          file: "paper.qmd",
          added: 1,
          removed: 1,
          unifiedDiff:
            "--- a/paper.qmd\n+++ b/paper.qmd\n@@ -1,3 +1,3 @@\n # Title\n \n-Initial prose.\n+Polished abstract prose.",
        },
      ],
    };

    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });

      if (url.endsWith("/__prozen/history")) {
        return Response.json(historyPayload);
      }
      if (url.includes("/__prozen/revisions/rev_1")) {
        return Response.json(detailPayload);
      }
      if (url.endsWith("/__prozen/checkpoints")) {
        return Response.json({ ok: true, revision: historyPayload.revisions[1], branches: historyPayload.branches });
      }
      if (url.endsWith("/__prozen/rollback")) {
        return Response.json({ ok: true, revision: historyPayload.revisions[0], branches: historyPayload.branches });
      }
      if (url.endsWith("/__prozen/branches")) {
        return Response.json(
          {
            ok: true,
            branch: {
              id: "reviewer-pass",
              name: "Reviewer Pass",
              baseRevisionId: "rev_1",
              headRevisionId: "rev_3",
              pass1VersionId: "p1_1",
              createdBy: "alice@uni.edu",
              createdAt: "2026-12-11T00:06:00Z",
              status: "active",
            },
          },
          { status: 201 },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    let previewed: RelayRevisionDetail | null = null;
    let exitedPreview = false;
    let switchedBranch: string | null = null;

    const panel = new ProzenHistoryPanel({
      basePath: "/s/paper-demo",
      currentBranchId: "main",
      capabilities: {
        canComment: true,
        canEdit: true,
        canCheckpoint: true,
        canRollback: true,
        canBranch: true,
        canResync: false,
        canFullRender: false,
      },
      fetchFn: mockFetch,
      onPreviewSnapshot: (d) => {
        previewed = d;
      },
      onExitPreview: () => {
        exitedPreview = true;
      },
      onSwitchBranch: (id) => {
        switchedBranch = id;
      },
    });

    panel.open();
    await panel.refresh();

    // Renders all 3 revisions + branch selector options
    const items = panel.drawerEl.querySelectorAll(".prozen-rev-item");
    expect(items.length).toBe(3);
    expect(panel.drawerEl.querySelectorAll(".prozen-branch-select option").length).toBe(2);
    expect(panel.drawerEl.textContent).toContain("Polished abstract");
    expect(panel.drawerEl.textContent).toContain("alice@uni.edu");

    // Select rev_1 -> renders unified diff with + and - lines
    await panel.selectRevision("rev_1");
    expect(panel.drawerEl.querySelectorAll(".prozen-diff-line.add").length).toBe(1);
    expect(panel.drawerEl.querySelectorAll(".prozen-diff-line.del").length).toBe(1);

    // Enter & exit time-travel preview
    panel.drawerEl.querySelector<HTMLButtonElement>(".prozen-detail-preview-btn")!.click();
    expect(previewed).not.toBeNull();
    expect(panel.previewBannerEl.style.display).not.toBe("none");
    panel.previewBannerEl.querySelector<HTMLButtonElement>(".prozen-preview-exit-btn")!.click();
    expect(exitedPreview).toBe(true);
    expect(panel.previewBannerEl.style.display).toBe("none");

    // Save checkpoint, rollback, and create branch
    await panel.saveCheckpoint("Before figures");
    await panel.rollbackTo("rev_0");
    await panel.createBranchFrom("rev_1", "Reviewer Pass");

    expect(calls.some((c) => c.url === "/s/paper-demo/__prozen/checkpoints" && c.method === "POST")).toBe(true);
    expect(calls.some((c) => c.url === "/s/paper-demo/__prozen/rollback" && c.method === "POST")).toBe(true);
    expect(calls.some((c) => c.url === "/s/paper-demo/__prozen/branches" && c.method === "POST")).toBe(true);
    expect(switchedBranch === "reviewer-pass").toBe(true);

    // Downgrade to viewer capabilities -> checkpoint form, restore, and branch UI hidden
    panel.updateCapabilities({
      canComment: false,
      canEdit: false,
      canCheckpoint: false,
      canRollback: false,
      canBranch: false,
      canResync: false,
      canFullRender: false,
    });
    expect(panel.drawerEl.querySelector<HTMLElement>(".prozen-checkpoint-form")!.style.display).toBe("none");
    expect(panel.drawerEl.querySelector(".prozen-detail-restore-btn")).toBeNull();
    expect(panel.drawerEl.querySelector(".prozen-new-branch-form")).toBeNull();

    panel.destroy();
  });

  test("ProzenCommentsPanel creates, replies, resolves, jumps to live line, and gates read-only viewers", () => {
    installDom("<!doctype html><html><head></head><body><main><p>Doc</p></main></body></html>");

    const doc = new Y.Doc();
    const text = "# Heading\n\nFirst paragraph line.\n\nSecond paragraph line.\n";
    getOrCreateFileText(doc, "paper.qmd", text);

    // Offset <-> line helpers
    const r = lineRangeToOffsets(text, 3, 3);
    expect(text.slice(r.startOffset, r.endOffset)).toBe("First paragraph line.");
    expect(offsetToLine(text, r.startOffset)).toBe(3);

    let lastOpen = -1;
    let jumped: { file: string; line: number } | undefined;

    const panel = new ProzenCommentsPanel({
      doc,
      canComment: true,
      getUser: () => ({ name: "Reviewer", color: "#059669", email: "reviewer@uni.edu" }),
      onJumpToFileLine: (file, line) => {
        jumped = { file, line };
      },
      onCountChange: (openCount) => {
        lastOpen = openCount;
      },
    });

    // Start and post comment anchored to line 3
    panel.startCommentOnBlock("paper.qmd", 3, 3);
    const textarea = panel.drawerEl.querySelector<HTMLTextAreaElement>(".prozen-composer-input")!;
    textarea.value = "Clarify the sample size here.";
    panel.drawerEl.querySelector<HTMLFormElement>(".prozen-comment-composer")!.dispatchEvent(
      new window.Event("submit", { cancelable: true }),
    );

    expect(listAnchoredComments(doc).length).toBe(1);
    expect(lastOpen).toBe(1);
    expect(panel.drawerEl.textContent).toContain("Clarify the sample size here.");

    // Click quote -> jumps to line 3
    panel.drawerEl.querySelector<HTMLButtonElement>(".prozen-comment-quote-btn")!.click();
    expect(jumped).toEqual({ file: "paper.qmd", line: 3 });

    // Reply to comment
    const replyInput = panel.drawerEl.querySelector<HTMLInputElement>(".prozen-reply-input")!;
    replyInput.value = "Good point, updated!";
    panel.drawerEl.querySelector<HTMLFormElement>(".prozen-reply-form")!.dispatchEvent(
      new window.Event("submit", { cancelable: true }),
    );
    expect(listAnchoredComments(doc)[0]!.replies?.length).toBe(1);
    expect(panel.drawerEl.textContent).toContain("Good point, updated!");

    // Resolve comment -> open count drops to 0 and card disappears from "Open" tab
    panel.drawerEl.querySelector<HTMLButtonElement>(".prozen-comment-resolve-btn")!.click();
    expect(lastOpen).toBe(0);
    expect(panel.drawerEl.querySelectorAll(".prozen-comment-card").length).toBe(0);

    // Switch to "Resolved" tab -> card reappears
    panel.drawerEl.querySelector<HTMLButtonElement>('[data-filter="resolved"]')!.click();
    expect(panel.drawerEl.querySelectorAll(".prozen-comment-card").length).toBe(1);

    // Read-only viewer mode hides action buttons & reply form
    panel.setCanComment(false);
    expect(panel.drawerEl.querySelector(".prozen-reply-form")).toBeNull();
    expect(panel.drawerEl.querySelector(".prozen-comment-resolve-btn")).toBeNull();

    panel.destroy();
    doc.destroy();
  });

  test("ProzenClient strictly hides Re-sync & Full Render in relay mode, enforces commenter role, and shows prose_rejected toast", () => {
    installDom(`<!doctype html>
      <html>
        <head>
          <meta name="prozen-mode" content="relay" />
          <meta name="prozen-base" content="/s/paper-demo" />
          <meta name="prozen-branch" content="alt-draft" />
        </head>
        <body>
          <main><p>Hello world</p></main>
        </body>
      </html>`);

    const meta = readRelayMetaFromDocument(document);
    expect(meta).toEqual({ mode: "relay", basePath: "/s/paper-demo", branchId: "alt-draft" });

    const client = new ProzenClient({ autoConnect: false });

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

    // 1. Editor on remote relay: Re-sync & Full Render MUST be hidden; History + Comments + Edit visible
    client.handleMessage({
      type: "connected",
      manifest,
      syncing: false,
      rendering: false,
      editors: [],
      browserEdit: true,
      crdt: true,
      mode: "relay",
      role: "editor",
      user: { name: "Alice", email: "alice@uni.edu" },
      sessionId: "paper-demo",
      branchId: "alt-draft",
      capabilities: {
        canComment: true,
        canEdit: true,
        canCheckpoint: true,
        canRollback: true,
        canBranch: true,
        canResync: false,
        canFullRender: false,
      },
    });

    const resyncBtn = document.querySelector<HTMLButtonElement>(".prozen-resync-btn")!;
    const renderBtn = document.querySelector<HTMLButtonElement>(".prozen-render-btn")!;
    const historyBtn = document.querySelector<HTMLButtonElement>(".prozen-history-btn")!;
    const commentsBtn = document.querySelector<HTMLButtonElement>(".prozen-comments-btn")!;
    const configBtn = document.querySelector<HTMLButtonElement>(".prozen-config-btn")!;

    expect(resyncBtn.style.display).toBe("none");
    expect(renderBtn.style.display).toBe("none");
    expect(historyBtn.style.display).not.toBe("none");
    expect(historyBtn.textContent).toContain("alt-draft");
    expect(commentsBtn.style.display).not.toBe("none");
    expect(configBtn.style.display).not.toBe("none");
    expect(document.documentElement.getAttribute("data-prozen-edit-mode")).toBe("active");

    // 2. Commenter role: editing disabled, config button hidden, Comments still enabled
    client.handleMessage({
      type: "connected",
      manifest,
      syncing: false,
      rendering: false,
      editors: [],
      browserEdit: false,
      crdt: true,
      mode: "relay",
      role: "commenter",
      user: { name: "Reviewer", email: "reviewer@uni.edu" },
      sessionId: "paper-demo",
      branchId: "alt-draft",
      capabilities: {
        canComment: true,
        canEdit: false,
        canCheckpoint: false,
        canRollback: false,
        canBranch: false,
        canResync: false,
        canFullRender: false,
      },
    });
    expect(document.documentElement.getAttribute("data-prozen-edit-mode")).toBe("preview");
    expect(configBtn.style.display).toBe("none");
    expect(commentsBtn.style.display).not.toBe("none");
    expect(resyncBtn.style.display).toBe("none");
    expect(renderBtn.style.display).toBe("none");

    // 3. `prose_rejected` message shows warning toast
    client.handleMessage({
      type: "prose_rejected",
      file: "paper.qmd",
      reason: "Executable code cell modified",
    });
    const toast = document.querySelector<HTMLDivElement>(".prozen-toast")!;
    expect(toast.style.display).not.toBe("none");
    expect(toast.textContent).toContain("paper.qmd: Executable code cell modified");
  });
});
