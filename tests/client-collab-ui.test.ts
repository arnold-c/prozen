import { afterEach, describe, expect, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import {
  type PreviewManifest,
  type RelayHistoryPayload,
  type RelayRevisionDetail,
  MANIFEST_VERSION,
  Y,
  addAnchoredComment,
  getOrCreateFileText,
  listAnchoredComments,
} from "@prozen/shared";
import {
  ProzenCommentsPanel,
  findQuoteRangeInElement,
  lineRangeToOffsets,
  offsetToLine,
} from "../client/src/comments-ui.ts";
import {
  HISTORY_KEEP_OPEN_KEY,
  ProzenHistoryPanel,
  buildActiveBranchTimeline,
  computeGitGraphLayout,
} from "../client/src/history-ui.ts";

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
  test("ProzenHistoryPanel renders active-branch lineage, nested branch forks, inline details, GitKraken-style graph, hover popup, and double-click switch", async () => {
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
          headRevisionId: "rev_3",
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
        {
          id: "rev_3",
          parentId: "rev_2",
          branchId: "alt-draft",
          pass1VersionId: "p1_1",
          kind: "named",
          authors: ["bob@uni.edu"],
          message: "Alternative framing",
          stats: { filesChanged: 1, linesAdded: 3, linesRemoved: 1 },
          restoredFrom: null,
          createdAt: "2026-12-11T00:07:00Z",
        },
      ],
      activePeers: [
        {
          id: "peer-alice",
          branchId: "main",
          name: "Alice",
          email: "alice@uni.edu",
          color: "#2563eb",
          role: "editor",
          editing: { file: "paper.qmd", startLine: 12, endLine: 15 },
        },
        {
          id: "peer-bob",
          branchId: "alt-draft",
          name: "Bob",
          email: "bob@uni.edu",
          color: "#10b981",
          role: "editor",
          editing: { file: "paper.qmd", startLine: 22, endLine: 25 },
        },
      ],
    };

    // Pure helper checks: active branch lineage only includes rev_1 & rev_0 with alt-draft nested at rev_0
    const tl = buildActiveBranchTimeline(historyPayload, "main");
    expect(tl.rows.map((r) => r.rev.id)).toEqual(["rev_1", "rev_0"]);
    expect(tl.rows[0]!.isCurrentHead).toBe(true);
    expect(tl.rows[1]!.nestedBranches.length).toBe(1);
    expect(tl.rows[1]!.nestedBranches[0]!.branch.id).toBe("alt-draft");
    expect(tl.rows[1]!.nestedBranches[0]!.commitCount).toBe(2);

    // Pure helper check: LCA when viewing a feature branch forked off rev_1 (not root rev_0!)
    // ensures `main` nests at rev_1 (its true divergence point), NOT rev_0!
    const lcaHistory: RelayHistoryPayload = {
      ...historyPayload,
      branches: [
        { ...historyPayload.branches[0]!, baseRevisionId: "rev_0", headRevisionId: "rev_main2" },
        { ...historyPayload.branches[1]!, id: "feat", name: "Feat", baseRevisionId: "rev_1", headRevisionId: "rev_feat1" },
      ],
      revisions: [
        historyPayload.revisions[0]!, // rev_0 (root)
        historyPayload.revisions[1]!, // rev_1 (parent: rev_0)
        { ...historyPayload.revisions[1]!, id: "rev_main2", parentId: "rev_1", branchId: "main", createdAt: "2026-12-11T00:06:00Z" },
        { ...historyPayload.revisions[2]!, id: "rev_feat1", parentId: "rev_1", branchId: "feat", createdAt: "2026-12-11T00:07:00Z" },
      ],
    };
    const featTl = buildActiveBranchTimeline(lcaHistory, "feat");
    expect(featTl.rows.map((r) => r.rev.id)).toEqual(["rev_feat1", "rev_1", "rev_0"]);
    expect(featTl.rows[1]!.nestedBranches.map((n) => [n.branch.id, n.commitCount])).toEqual([
      ["main", 1],
    ]);
    expect(featTl.rows[2]!.nestedBranches.length).toBe(0);

    // Pure helper checks: Git graph places all 4 revisions topologically with smooth fork curve into rev_0
    const graph = computeGitGraphLayout(historyPayload, "main");
    expect(graph.laneCount).toBe(2);
    expect(graph.rows.map((r) => r.rev.id)).toEqual(["rev_3", "rev_2", "rev_1", "rev_0"]);
    const rev0Graph = graph.rows.find((r) => r.rev.id === "rev_0")!;
    expect(rev0Graph.segments.some((s) => s.kind === "curve-in" && s.fromLane === 1 && s.toLane === 0)).toBe(true);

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
      if (url.includes("/__prozen/revisions/rev_0")) {
        return Response.json({
          revision: historyPayload.revisions[0]!,
          files: { "paper.qmd": "# Title\n\nInitial prose.\n" },
          diffs: [],
        });
      }
      if (url.includes("/__prozen/revisions/rev_1")) {
        return Response.json(detailPayload);
      }
      if (url.includes("/__prozen/revisions/rev_3")) {
        return Response.json({
          revision: historyPayload.revisions[3]!,
          files: { "paper.qmd": "# Title\n\nAlternative framing.\n" },
          diffs: [],
        });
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
              headRevisionId: "rev_4",
              pass1VersionId: "p1_1",
              createdBy: "alice@uni.edu",
              createdAt: "2026-12-11T00:08:00Z",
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
    const switches: Array<{ id: string; keepOpen?: boolean }> = [];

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
      onSwitchBranch: (id, opts) => {
        switches.push({ id, keepOpen: opts?.keepHistoryOpen });
      },
    });

    panel.open();
    await panel.refresh();

    // 1. Default Branch view shows ONLY active branch's 2 revisions (rev_1, rev_0), NOT alt-draft commits!
    const items = panel.drawerEl.querySelectorAll(".prozen-rev-item");
    expect(items.length).toBe(2);
    expect(panel.drawerEl.querySelectorAll(".prozen-branch-select option").length).toBe(2);

    // Highlighted current revision band & current row badge
    const currentBand = panel.drawerEl.querySelector<HTMLElement>(".prozen-current-rev-band")!;
    expect(currentBand.style.display).not.toBe("none");
    expect(currentBand.textContent).toContain("rev_1");
    expect(items[0]!.classList.contains("is-current")).toBe(true);
    expect(items[0]!.textContent).toContain("CURRENT");

    // Nested depth-1 fork tag appears inside originating node rev_0 with tree icon to its left + live Bob indicator
    const rev0Wrapper = panel.drawerEl.querySelector<HTMLElement>('.prozen-rev-wrapper[data-rev-id="rev_0"]')!;
    const forksRow = rev0Wrapper.querySelector<HTMLElement>(".prozen-nested-forks")!;
    expect(forksRow.firstElementChild?.querySelector(".prozen-forks-tree-icon")).not.toBeNull();
    const nestedTag = rev0Wrapper.querySelector<HTMLButtonElement>('.prozen-nested-branch-tag[data-branch-id="alt-draft"]')!;
    expect(nestedTag).not.toBeNull();
    expect(nestedTag.textContent).toContain("Alt Draft (2)");
    expect(nestedTag.querySelector(".prozen-branch-peer-dot.editing")).not.toBeNull();

    // Active branch HEAD (rev_1) displays Alice's live editing presence chip
    expect(items[0]!.textContent).toContain("Alice");
    expect(items[0]!.textContent).toContain("editing paper.qmd:12");

    // Single-clicking nested tag does NOT switch branch; double-clicking DOES switch & keeps History open!
    nestedTag.click();
    expect(switches.length).toBe(0);
    nestedTag.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    expect(switches[0]).toEqual({ id: "alt-draft", keepOpen: true });
    expect(sessionStorage.getItem(HISTORY_KEEP_OPEN_KEY)).toBe("1");

    // Clicking a PREVIOUS revision (rev_0) renders "Restore version" BEFORE "Preview version"
    await panel.selectRevision("rev_0");
    const rev0WrapperAfter = panel.drawerEl.querySelector<HTMLElement>('.prozen-rev-wrapper[data-rev-id="rev_0"]')!;
    const rev0Actions = Array.from(
      rev0WrapperAfter.querySelectorAll<HTMLButtonElement>(".prozen-detail-actions button"),
    ).map((b) => b.textContent?.trim());
    expect(rev0Actions).toEqual(["Restore version", "Preview version"]);

    // 2. Clicking rev_1 expands Change Details INLINE immediately underneath rev_1 (inside rev_1's wrapper, above rev_0!)
    await panel.selectRevision("rev_1");
    const rev1Wrapper = panel.drawerEl.querySelector<HTMLElement>('.prozen-rev-wrapper[data-rev-id="rev_1"]')!;
    const inlineDetail = rev1Wrapper.querySelector<HTMLElement>('.prozen-inline-detail[data-detail-for="rev_1"]')!;
    expect(inlineDetail).not.toBeNull();
    expect(inlineDetail.previousElementSibling?.getAttribute("data-rev-id")).toBe("rev_1");
    expect(inlineDetail.querySelectorAll(".prozen-diff-line.add").length).toBe(1);
    expect(inlineDetail.querySelectorAll(".prozen-diff-line.del").length).toBe(1);

    // Enter & exit time-travel preview from inline details
    inlineDetail.querySelector<HTMLButtonElement>(".prozen-detail-preview-btn")!.click();
    expect(previewed).not.toBeNull();
    expect(panel.previewBannerEl.style.display).not.toBe("none");
    panel.previewBannerEl.querySelector<HTMLButtonElement>(".prozen-preview-exit-btn")!.click();
    expect(exitedPreview).toBe(true);
    expect(panel.previewBannerEl.style.display).toBe("none");

    // 3. Toggle to GitKraken-style Graph view -> renders all 4 revisions with SVG nodes, fork curves & live presence
    panel.setViewMode("graph");
    const graphRows = panel.drawerEl.querySelectorAll(".prozen-graph-row");
    expect(graphRows.length).toBe(4);
    expect(panel.drawerEl.querySelectorAll(".prozen-graph-svg circle.prozen-graph-node-dot").length).toBe(4);
    expect(panel.drawerEl.querySelectorAll(".prozen-graph-svg path").length).toBeGreaterThanOrEqual(1);

    // Graph nodes show who is currently editing each branch!
    const rev3Row = panel.drawerEl.querySelector<HTMLElement>('.prozen-graph-row[data-rev-id="rev_3"]')!;
    expect(rev3Row.textContent).toContain("Bob");
    expect(rev3Row.textContent).toContain("editing paper.qmd:22");
    const rev1GraphRow = panel.drawerEl.querySelector<HTMLElement>('.prozen-graph-row[data-rev-id="rev_1"]')!;
    expect(rev1GraphRow.textContent).toContain("Alice");

    // Hovering a graph node shows tooltip with edit time, authors, AND active collaborator
    rev3Row.dispatchEvent(new window.MouseEvent("mouseenter", { bubbles: false }));
    expect(panel.tooltipEl.style.display).not.toBe("none");
    expect(panel.tooltipEl.textContent).toContain("bob@uni.edu");
    expect(panel.tooltipEl.textContent).toContain("Edited:");
    expect(panel.tooltipEl.textContent).toContain("Active now:");
    rev3Row.dispatchEvent(new window.MouseEvent("mouseleave", { bubbles: false }));
    expect(panel.tooltipEl.style.display).toBe("none");

    // Clicking a graph node opens inline details right underneath WITH "Restore version" before "Preview version"!
    await panel.selectRevision("rev_3");
    const rev3Wrapper = panel.drawerEl.querySelector<HTMLElement>('.prozen-graph-wrapper[data-rev-id="rev_3"]')!;
    expect(rev3Wrapper.querySelector('.prozen-inline-detail[data-detail-for="rev_3"]')).not.toBeNull();
    const rev3GraphActions = Array.from(
      rev3Wrapper.querySelectorAll<HTMLButtonElement>(".prozen-detail-actions button"),
    ).map((b) => b.textContent?.trim());
    expect(rev3GraphActions).toEqual(["Restore version", "Preview version"]);

    // 4. Save checkpoint, rollback, and create branch
    await panel.saveCheckpoint("Before figures");
    await panel.rollbackTo("rev_0");
    await panel.createBranchFrom("rev_1", "Reviewer Pass");

    expect(calls.some((c) => c.url === "/s/paper-demo/__prozen/checkpoints" && c.method === "POST")).toBe(true);
    expect(calls.some((c) => c.url === "/s/paper-demo/__prozen/rollback" && c.method === "POST")).toBe(true);
    expect(calls.some((c) => c.url === "/s/paper-demo/__prozen/branches" && c.method === "POST")).toBe(true);
    expect(switches[switches.length - 1]?.id).toBe("reviewer-pass");

    // Downgrade to viewer capabilities -> checkpoint form, restore, and branch UI hidden
    await panel.selectRevision("rev_0");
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

    // Simulate landing on the switched branch after double-clicking a branch tag -> History drawer stays open!
    sessionStorage.setItem(HISTORY_KEEP_OPEN_KEY, "1");
    const client = new ProzenClient({ autoConnect: false });
    expect(document.querySelector(".prozen-history-drawer")?.classList.contains("open")).toBe(true);
    expect(sessionStorage.getItem(HISTORY_KEEP_OPEN_KEY)).toBeNull();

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

    // 1. Token-mode editor (no verified email): History drawer offers editable display name instead of locking to "Collaborator"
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
      user: { name: "Collaborator" },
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
    const tokenNameInput = document.querySelector<HTMLInputElement>(".prozen-identity-name-input")!;
    expect(tokenNameInput).not.toBeNull();
    tokenNameInput.value = "Callum";
    tokenNameInput.dispatchEvent(new window.Event("input"));
    expect(document.querySelector<HTMLInputElement>("#prozen-user-name-input")?.value).toBe("Callum");

    // 2. Verified Cloudflare Access editor: Re-sync & Full Render hidden; verified email badge shown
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

    expect(document.querySelector(".prozen-identity-badge.verified")?.textContent).toContain("alice@uni.edu");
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

  test("verified users can edit cosmetic display name in History, Comments, and Settings while keeping verified email & commenter history/branch switching", async () => {
    installDom(`<!doctype html>
      <html>
        <head>
          <meta name="prozen-mode" content="relay" />
          <meta name="prozen-base" content="/s/paper-demo" />
          <meta name="prozen-branch" content="main" />
        </head>
        <body>
          <main><p data-prozen-editable="true" data-prozen-file="paper.qmd" data-prozen-line="3" data-prozen-line-end="4">Sample prose.</p></main>
        </body>
      </html>`);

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

    // Connect as a verified commenter with an opaque alphanumeric email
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
      user: { name: "X9k2m7", email: "x9k2m7@uni.edu" },
      sessionId: "paper-demo",
      branchId: "main",
      branches: [
        {
          id: "main",
          name: "main",
          baseRevisionId: "rev_0",
          headRevisionId: "rev_1",
          pass1VersionId: "p1_1",
          createdBy: "host@uni.edu",
          createdAt: "2026-12-11T00:00:00Z",
          status: "active",
        },
        {
          id: "alt-draft",
          name: "Alt Draft",
          baseRevisionId: "rev_0",
          headRevisionId: "rev_2",
          pass1VersionId: "p1_1",
          createdBy: "host@uni.edu",
          createdAt: "2026-12-11T00:05:00Z",
          status: "active",
        },
      ],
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

    // Commenter STILL sees History button and BOTH branches in the branch selector!
    const historyBtn = document.querySelector<HTMLButtonElement>(".prozen-history-btn")!;
    expect(historyBtn.style.display).not.toBe("none");
    const branchOpts = Array.from(
      document.querySelectorAll<HTMLOptionElement>("#prozen-branch-select option"),
    ).map((o) => o.value);
    expect(branchOpts).toEqual(["main", "alt-draft"]);

    // Verified email badge stays visible, AND Display Name input is editable in History & Comments!
    expect(document.querySelector(".prozen-identity-badge.verified")?.textContent).toContain("x9k2m7@uni.edu");
    const histNameInput = document.querySelector<HTMLInputElement>("#prozen-history-name-input")!;
    expect(histNameInput).not.toBeNull();
    expect(histNameInput.disabled).toBe(false);

    const commentsNameInput = document.querySelector<HTMLInputElement>("#prozen-comments-name-input")!;
    expect(commentsNameInput).not.toBeNull();
    commentsNameInput.value = "Dr. Callum";
    commentsNameInput.dispatchEvent(new window.Event("input"));

    expect(histNameInput.value).toBe("Dr. Callum");
    expect(localStorage.getItem("prozen:verifiedDisplayName:x9k2m7@uni.edu")).toBe("Dr. Callum");

    // History drawer formats opaque verified email using displayNames map
    const historyWithLabels: RelayHistoryPayload = {
      sessionId: "paper-demo",
      rootFile: "paper.qmd",
      displayNames: { "x9k2m7@uni.edu": "Dr. Callum" },
      branches: [
        {
          id: "main",
          name: "main",
          baseRevisionId: "rev_0",
          headRevisionId: "rev_0",
          pass1VersionId: "p1_1",
          createdBy: "x9k2m7@uni.edu",
          createdAt: "2026-12-11T00:00:00Z",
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
          authors: ["x9k2m7@uni.edu"],
          message: "Initial",
          stats: { filesChanged: 1, linesAdded: 1, linesRemoved: 0 },
          restoredFrom: null,
          createdAt: "2026-12-11T00:00:00Z",
        },
      ],
    };

    const panel = new ProzenHistoryPanel({
      basePath: "/s/paper-demo",
      currentBranchId: "main",
      capabilities: {
        canComment: true,
        canEdit: false,
        canCheckpoint: false,
        canRollback: false,
        canBranch: false,
        canResync: false,
        canFullRender: false,
      },
      fetchFn: (async () => Response.json(historyWithLabels)) as unknown as typeof fetch,
      onPreviewSnapshot: () => {},
      onExitPreview: () => {},
      onSwitchBranch: () => {},
    });
    panel.open();
    await panel.refresh();
    expect(panel.drawerEl.textContent).toContain("Dr. Callum (x9k2m7@uni.edu)");
    panel.destroy();
  });

  test("ProzenCommentsPanel renders inline margin bubbles, matches exact quote ranges, supports hover quick reply/resolve/delete, and focuses sidebar on click", () => {
    installDom(`<!doctype html>
      <html>
        <head></head>
        <body>
          <main>
            <p id="p1" data-prozen-editable="true" data-prozen-file="paper.qmd" data-prozen-line="3" data-prozen-line-end="4">First <em>emphasized</em> paragraph line.</p>
            <p id="p2" data-prozen-editable="true" data-prozen-file="paper.qmd" data-prozen-line="5" data-prozen-line-end="6">Second paragraph line.</p>
          </main>
        </body>
      </html>`);

    const p1 = document.getElementById("p1") as HTMLElement;
    const matchedRange = findQuoteRangeInElement(p1, "emphasized paragraph");
    expect(matchedRange).not.toBeNull();
    expect(matchedRange!.toString()).toBe("emphasized paragraph");

    const doc = new Y.Doc();
    const text = "# Heading\n\nFirst *emphasized* paragraph line.\n\nSecond paragraph line.\n";
    getOrCreateFileText(doc, "paper.qmd", text);

    const panel = new ProzenCommentsPanel({
      doc,
      canComment: true,
      getUser: () => ({ name: "Dr. Callum", color: "#059669", email: "callum@uni.edu" }),
      onJumpToFileLine: () => {},
    });

    // Add two comments on p1 -> single grouped bubble with count "2"
    panel.startCommentDraft({
      file: "paper.qmd",
      startOffset: 17,
      endOffset: 37,
      exactQuote: "emphasized paragraph",
      line: 3,
    });
    panel.drawerEl.querySelector<HTMLTextAreaElement>(".prozen-composer-input")!.value =
      "Clarify emphasis here.";
    panel.drawerEl.querySelector<HTMLFormElement>(".prozen-comment-composer")!.dispatchEvent(
      new window.Event("submit", { cancelable: true }),
    );
    panel.close();

    panel.startCommentDraft({
      file: "paper.qmd",
      startOffset: 11,
      endOffset: 16,
      exactQuote: "First",
      line: 3,
    });
    panel.drawerEl.querySelector<HTMLTextAreaElement>(".prozen-composer-input")!.value =
      "Second note on same paragraph.";
    panel.drawerEl.querySelector<HTMLFormElement>(".prozen-comment-composer")!.dispatchEvent(
      new window.Event("submit", { cancelable: true }),
    );
    panel.close();

    const bubbles = panel.markersLayerEl.querySelectorAll<HTMLButtonElement>(".prozen-comment-bubble");
    expect(bubbles.length).toBe(1);
    expect(bubbles[0]!.textContent).toContain("2");
    expect(p1.getAttribute("data-prozen-has-comments")).toBe("2");

    // Hovering the bubble displays the interactive hover popover AND highlights the anchored block
    bubbles[0]!.dispatchEvent(new window.MouseEvent("mouseenter", { bubbles: false }));
    expect(panel.popoverEl.style.display).not.toBe("none");
    expect(panel.popoverEl.textContent).toContain("Clarify emphasis here.");
    expect(panel.popoverEl.textContent).toContain("Second note on same paragraph.");
    expect(
      p1.classList.contains("prozen-comment-block-hover") ||
        p1.classList.contains("prozen-comment-block-hover-exact"),
    ).toBe(true);

    // Quick-reply directly inside the hover popover WITHOUT launching the sidebar!
    expect(panel.isOpen()).toBe(false);
    const popReplyInput = panel.popoverEl.querySelector<HTMLInputElement>(".prozen-popover-reply-input")!;
    popReplyInput.value = "Replied inline from hover!";
    panel.popoverEl.querySelector<HTMLFormElement>(".prozen-popover-reply-form")!.dispatchEvent(
      new window.Event("submit", { cancelable: true }),
    );
    expect(panel.isOpen()).toBe(false);
    expect(listAnchoredComments(doc)[0]!.replies?.[0]?.body).toBe("Replied inline from hover!");
    expect(panel.popoverEl.textContent).toContain("Replied inline from hover!");

    // Quick-resolve the first comment from inside the hover popover -> bubble count drops from 2 to 1!
    panel.popoverEl.querySelector<HTMLButtonElement>(".prozen-popover-resolve-btn")!.click();
    const afterResolveBubbles = panel.markersLayerEl.querySelectorAll<HTMLButtonElement>(
      ".prozen-comment-bubble",
    );
    expect(afterResolveBubbles.length).toBe(1);
    expect(p1.getAttribute("data-prozen-has-comments")).toBe("1");

    // Clicking the bubble opens the main Comments sidebar with that comment focused & hides the popover!
    const remainingId = afterResolveBubbles[0]!.dataset.primaryCommentId!;
    afterResolveBubbles[0]!.click();
    expect(panel.isOpen()).toBe(true);
    expect(panel.popoverEl.style.display).toBe("none");
    const focusedCard = panel.drawerEl.querySelector<HTMLElement>(
      `.prozen-comment-card[data-comment-id="${remainingId}"]`,
    );
    expect(focusedCard?.classList.contains("focused")).toBe(true);

    // Re-hover & delete the remaining comment from the popover -> bubble & popover disappear completely!
    panel.close();
    const lastBubble = panel.markersLayerEl.querySelector<HTMLButtonElement>(".prozen-comment-bubble")!;
    lastBubble.dispatchEvent(new window.MouseEvent("mouseenter", { bubbles: false }));
    panel.popoverEl.querySelector<HTMLButtonElement>(".prozen-popover-delete-btn")!.click();
    expect(panel.markersLayerEl.querySelectorAll(".prozen-comment-bubble").length).toBe(0);
    expect(panel.popoverEl.style.display).toBe("none");
    expect(p1.hasAttribute("data-prozen-has-comments")).toBe(false);

    panel.destroy();
    doc.destroy();
  });

  test("ProzenClient hides History button when canViewHistory=false and ProzenCommentsPanel gates Resolve/Delete by commentLevel (own, resolve, moderate, none)", () => {
    installDom(`<!doctype html>
      <html>
        <head>
          <meta name="prozen-mode" content="relay" />
          <meta name="prozen-base-path" content="/s/paper-perms" />
          <meta name="prozen-branch" content="main" />
        </head>
        <body>
          <main>
            <p id="p1" data-prozen-editable="true" data-prozen-file="paper.qmd" data-prozen-line="3" data-prozen-line-end="4">Shared paragraph text for comments.</p>
          </main>
        </body>
      </html>`);

    const client = new ProzenClient();
    const manifest = {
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

    // 1. Default viewer (canViewHistory: false) -> History button is hidden
    client.handleMessage({
      type: "connected",
      manifest,
      syncing: false,
      editors: [],
      browserEdit: false,
      crdt: true,
      mode: "relay",
      role: "viewer",
      user: { name: "Reader", email: "reader@uni.edu" },
      sessionId: "paper-perms",
      branchId: "main",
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
      ],
      capabilities: {
        canEdit: false,
        canComment: false,
        canCheckpoint: false,
        canRollback: false,
        canBranch: false,
        canResync: false,
        canFullRender: false,
        canViewHistory: false,
        allowedBranches: "main",
        commentLevel: "none",
      },
    });
    const historyBtn = document.querySelector<HTMLButtonElement>(".prozen-history-btn")!;
    expect(historyBtn.style.display).toBe("none");

    // 2. Main-only commenter (canViewHistory: true, allowedBranches: "main") -> History button visible, branch selector disabled
    client.handleMessage({
      type: "connected",
      manifest,
      syncing: false,
      editors: [],
      browserEdit: false,
      crdt: true,
      mode: "relay",
      role: "commenter",
      user: { name: "Bob", email: "bob@uni.edu" },
      sessionId: "paper-perms",
      branchId: "main",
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
      ],
      capabilities: {
        canEdit: false,
        canComment: true,
        canCheckpoint: false,
        canRollback: false,
        canBranch: false,
        canResync: false,
        canFullRender: false,
        canViewHistory: true,
        allowedBranches: "main",
        commentLevel: "own",
      },
    });
    expect(historyBtn.style.display).not.toBe("none");
    const branchSelect = document.querySelector<HTMLSelectElement>("#prozen-branch-select")!;
    expect(branchSelect.disabled).toBe(true);

    // 3. Verify ProzenCommentsPanel per-comment Resolve/Delete button gating for own / resolve / moderate / none
    const doc = new Y.Doc();
    getOrCreateFileText(doc, "paper.qmd", "# Title\n\nShared paragraph text for comments.\n");
    const aliceComment = addAnchoredComment(doc, {
      file: "paper.qmd",
      startOffset: 9,
      endOffset: 25,
      exactQuote: "Shared paragraph",
      body: "Alice's thread",
      author: { name: "Alice", color: "#2563eb", email: "alice@uni.edu" },
    })!;
    const bobComment = addAnchoredComment(doc, {
      file: "paper.qmd",
      startOffset: 26,
      endOffset: 43,
      exactQuote: "text for comments",
      body: "Bob's own thread",
      author: { name: "Bob", color: "#059669", email: "bob@uni.edu" },
    })!;

    const panel = new ProzenCommentsPanel({
      doc,
      canComment: true,
      commentLevel: "own",
      getUser: () => ({ name: "Bob", color: "#059669", email: "bob@uni.edu" }),
      onJumpToFileLine: () => {},
    });
    panel.open();

    // Level "own": Bob can reply to Alice's card, CANNOT resolve/delete Alice's card, CAN resolve/delete own card
    const aliceCardOwn = panel.drawerEl.querySelector<HTMLElement>(
      `.prozen-comment-card[data-comment-id="${aliceComment.id}"]`,
    )!;
    const bobCardOwn = panel.drawerEl.querySelector<HTMLElement>(
      `.prozen-comment-card[data-comment-id="${bobComment.id}"]`,
    )!;
    expect(aliceCardOwn.querySelector(".prozen-comment-resolve-btn")).toBeNull();
    expect(aliceCardOwn.querySelector(".prozen-comment-delete-btn")).toBeNull();
    expect(aliceCardOwn.querySelector(".prozen-reply-form")).not.toBeNull();
    expect(bobCardOwn.querySelector(".prozen-comment-resolve-btn")).not.toBeNull();
    expect(bobCardOwn.querySelector(".prozen-comment-delete-btn")).not.toBeNull();

    // Check inline hover popover matches "own" level too!
    const bubble = panel.markersLayerEl.querySelector<HTMLButtonElement>(".prozen-comment-bubble")!;
    bubble.dispatchEvent(new window.MouseEvent("mouseenter", { bubbles: false }));
    const alicePopOwn = panel.popoverEl.querySelector<HTMLElement>(
      `.prozen-comment-popover-item[data-comment-id="${aliceComment.id}"]`,
    )!;
    const bobPopOwn = panel.popoverEl.querySelector<HTMLElement>(
      `.prozen-comment-popover-item[data-comment-id="${bobComment.id}"]`,
    )!;
    expect(alicePopOwn.querySelector(".prozen-popover-resolve-btn")).toBeNull();
    expect(alicePopOwn.querySelector(".prozen-popover-delete-btn")).toBeNull();
    expect(alicePopOwn.querySelector(".prozen-popover-reply-form")).not.toBeNull();
    expect(bobPopOwn.querySelector(".prozen-popover-resolve-btn")).not.toBeNull();
    expect(bobPopOwn.querySelector(".prozen-popover-delete-btn")).not.toBeNull();

    // Level "resolve": Bob CAN resolve Alice's thread, still CANNOT delete Alice's thread (can delete own)
    panel.setCommentPermissions({ canComment: true, commentLevel: "resolve" });
    const aliceCardResolve = panel.drawerEl.querySelector<HTMLElement>(
      `.prozen-comment-card[data-comment-id="${aliceComment.id}"]`,
    )!;
    expect(aliceCardResolve.querySelector(".prozen-comment-resolve-btn")).not.toBeNull();
    expect(aliceCardResolve.querySelector(".prozen-comment-delete-btn")).toBeNull();

    // Level "moderate": Bob CAN resolve AND delete Alice's thread
    panel.setCommentPermissions({ canComment: true, commentLevel: "moderate" });
    const aliceCardMod = panel.drawerEl.querySelector<HTMLElement>(
      `.prozen-comment-card[data-comment-id="${aliceComment.id}"]`,
    )!;
    expect(aliceCardMod.querySelector(".prozen-comment-resolve-btn")).not.toBeNull();
    expect(aliceCardMod.querySelector(".prozen-comment-delete-btn")).not.toBeNull();

    // Level "none": read-only (no reply, resolve, or delete anywhere)
    panel.setCommentPermissions({ canComment: false, commentLevel: "none" });
    const bobCardNone = panel.drawerEl.querySelector<HTMLElement>(
      `.prozen-comment-card[data-comment-id="${bobComment.id}"]`,
    )!;
    expect(bobCardNone.querySelector(".prozen-comment-resolve-btn")).toBeNull();
    expect(bobCardNone.querySelector(".prozen-comment-delete-btn")).toBeNull();
    expect(bobCardNone.querySelector(".prozen-reply-form")).toBeNull();

    panel.destroy();
    doc.destroy();
  });

  test("ProzenCommentsPanel opens inline composer without opening sidebar, submits on Cmd/Ctrl+Enter, and pins deleted quotes without highlighting new text", () => {
    const doc = new Y.Doc();
    const initial = "# Title\n\nAlpha beta gamma sentence.\n";
    const yText = getOrCreateFileText(doc, "paper.qmd", initial);

    const p1 = document.createElement("p");
    p1.setAttribute("data-prozen-editable", "true");
    p1.setAttribute("data-prozen-file", "paper.qmd");
    p1.setAttribute("data-prozen-line", "3");
    p1.setAttribute("data-prozen-line-end", "4");
    p1.textContent = "Alpha beta gamma sentence.";
    p1.getBoundingClientRect = () =>
      ({
        top: 100,
        bottom: 124,
        left: 60,
        right: 460,
        width: 400,
        height: 24,
        x: 60,
        y: 100,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(p1);

    const panel = new ProzenCommentsPanel({
      doc,
      canComment: true,
      getUser: () => ({ name: "Alice", color: "#2563eb" }),
      onJumpToFileLine: () => {},
    });

    const quoteStart = initial.indexOf("beta gamma");
    panel.startCommentDraft({
      file: "paper.qmd",
      startOffset: quoteStart,
      endOffset: quoteStart + "beta gamma".length,
      exactQuote: "beta gamma",
      line: 3,
    });

    // Floating inline composer is visible, sidebar stays closed
    expect(panel.isOpen()).toBe(false);
    expect(panel.inlineComposerEl.style.display).not.toBe("none");

    // Cmd+Enter submits from the inline composer without opening sidebar
    const input = panel.inlineComposerEl.querySelector<HTMLTextAreaElement>(
      ".prozen-inline-composer-input",
    )!;
    input.value = "Tighten phrasing here.";
    input.dispatchEvent(
      new window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, cancelable: true }),
    );

    expect(panel.isOpen()).toBe(false);
    expect(panel.inlineComposerEl.style.display).toBe("none");
    expect(listAnchoredComments(doc).length).toBe(1);

    // Delete the quoted text and replace it with new text
    doc.transact(() => {
      yText.delete(quoteStart, "beta gamma".length);
      yText.insert(quoteStart, "brand new replacement");
    });
    p1.textContent = "Alpha brand new replacement sentence.";
    panel.refreshMarkers();

    // Hovering the bubble pins cleanly at a single location instead of highlighting the new block text
    const bubble = panel.markersLayerEl.querySelector<HTMLButtonElement>(".prozen-comment-bubble")!;
    bubble.dispatchEvent(new window.MouseEvent("mouseenter", { bubbles: false }));
    expect(p1.classList.contains("prozen-comment-block-pinned")).toBe(true);
    expect(p1.classList.contains("prozen-comment-block-hover")).toBe(false);
    expect(panel.highlightLayerEl.querySelector(".prozen-comment-anchor-pin")).not.toBeNull();
    expect(panel.popoverEl.textContent).toContain("original text removed");

    panel.destroy();
    doc.destroy();
  });

  test("ProzenClient hides Editing Mode and Scroll Sync controls on relay and sandbox, while preserving them for local servers", () => {
    const manifest: PreviewManifest = {
      version: MANIFEST_VERSION,
      rootFile: "paper.qmd",
      projectDir: "/paper",
      docDir: "/paper",
      renderedAt: "2026-12-12T00:00:00Z",
      watchedFiles: ["paper.qmd"],
      regions: {},
      cells: {},
      inlines: {},
      xrefs: {},
      citations: {},
    };

    // 1. Relay mode hides Editing Mode row and Scroll Sync button, and ignores stale local browserEditEnabled=false
    const relayWin = installDom(`<!doctype html>
      <html>
        <head>
          <meta name="prozen-mode" content="relay" />
          <meta name="prozen-base" content="/s/paper-demo" />
          <meta name="prozen-branch" content="main" />
        </head>
        <body><main><p>Shared doc</p></main></body>
      </html>`);
    relayWin.localStorage.setItem(
      "prozen:prefs:v1",
      JSON.stringify({
        browserEditEnabled: false,
        editLayout: "split",
        userName: "Alice",
        userColor: "#2563eb",
      }),
    );

    const relayClient = new ProzenClient({ autoConnect: false });
    relayClient.handleMessage({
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
      branchId: "main",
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

    const relayEditModeRow = document.querySelector<HTMLElement>(".prozen-edit-mode-row")!;
    const relayScrollBtn = document.querySelector<HTMLButtonElement>(".prozen-scroll-btn")!;
    expect(relayEditModeRow.style.display).toBe("none");
    expect(relayScrollBtn.style.display).toBe("none");
    expect(document.documentElement.getAttribute("data-prozen-edit-mode")).toBe("active");

    // Clicking the hidden external-mode button is a no-op on relay
    document.querySelector<HTMLButtonElement>('[data-mode="external"]')!.click();
    expect(document.documentElement.getAttribute("data-prozen-edit-mode")).toBe("active");
    relayWin.close();
    activeWin = null;

    // 2. Local server keeps Editing Mode row and Scroll Sync visible and interactive
    const localWin = installDom(`<!doctype html>
      <html>
        <head></head>
        <body><main><p>Local doc</p></main></body>
      </html>`);
    const localClient = new ProzenClient({ autoConnect: false });
    localClient.handleMessage({
      type: "connected",
      manifest,
      syncing: false,
      rendering: false,
      editors: [],
      browserEdit: true,
      crdt: true,
      mode: "local",
    });

    const localEditModeRow = document.querySelector<HTMLElement>(".prozen-edit-mode-row")!;
    const localScrollBtn = document.querySelector<HTMLButtonElement>(".prozen-scroll-btn")!;
    expect(localEditModeRow.style.display).not.toBe("none");
    expect(localScrollBtn.style.display).not.toBe("none");
    expect(document.documentElement.getAttribute("data-prozen-edit-mode")).toBe("active");

    document.querySelector<HTMLButtonElement>('[data-mode="external"]')!.click();
    expect(document.documentElement.getAttribute("data-prozen-edit-mode")).toBe("preview");
    localWin.close();
    activeWin = null;

    // 3. Browser sandbox also hides Editing Mode row and Scroll Sync even when mode is "local" (no history)
    installDom(`<!doctype html>
      <html>
        <head></head>
        <body><main><p>Sandbox doc</p></main></body>
      </html>`);
    const sandboxClient = new ProzenClient({ autoConnect: false });
    sandboxClient.bootLocalSandbox({
      manifest,
      files: { "paper.qmd": "# Sandbox\n\nHello.\n" },
    });

    const sandboxEditModeRow = document.querySelector<HTMLElement>(".prozen-edit-mode-row")!;
    const sandboxScrollBtn = document.querySelector<HTMLButtonElement>(".prozen-scroll-btn")!;
    expect(sandboxEditModeRow.style.display).toBe("none");
    expect(sandboxScrollBtn.style.display).toBe("none");
    expect(document.documentElement.getAttribute("data-prozen-edit-mode")).toBe("active");
  });

  test("ProzenHistoryPanel renders live working copy row, loads @working diff, and promotes it to a checkpoint", async () => {
    installDom("<!doctype html><html><head></head><body><main><p>Doc</p></main></body></html>");

    let committed = false;
    const fetchedUrls: string[] = [];

    const makeHistory = (): RelayHistoryPayload => ({
      sessionId: "paper-wc",
      rootFile: "paper.qmd",
      branches: [
        {
          id: "main",
          name: "main",
          baseRevisionId: "rev_0",
          headRevisionId: committed ? "rev_1" : "rev_0",
          pass1VersionId: "p1_1",
          createdBy: "host@lab.org",
          createdAt: "2026-12-11T00:00:00Z",
          status: "active",
        },
      ],
      revisions: committed
        ? [
            {
              id: "rev_0",
              parentId: null,
              branchId: "main",
              pass1VersionId: "p1_1",
              kind: "publish",
              authors: ["host@lab.org"],
              message: "Initial publish",
              stats: { filesChanged: 1, linesAdded: 3, linesRemoved: 0 },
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
              message: "Saved working edits",
              stats: { filesChanged: 1, linesAdded: 2, linesRemoved: 1 },
              restoredFrom: null,
              createdAt: "2026-12-11T00:02:00Z",
            },
          ]
        : [
            {
              id: "rev_0",
              parentId: null,
              branchId: "main",
              pass1VersionId: "p1_1",
              kind: "publish",
              authors: ["host@lab.org"],
              message: "Initial publish",
              stats: { filesChanged: 1, linesAdded: 3, linesRemoved: 0 },
              restoredFrom: null,
              createdAt: "2026-12-11T00:00:00Z",
            },
          ],
      ...(committed
        ? {}
        : {
            workingCopy: {
              main: {
                branchId: "main",
                parentId: "rev_0",
                stats: { filesChanged: 1, linesAdded: 2, linesRemoved: 1 },
                changedFiles: ["paper.qmd"],
                authors: ["alice@uni.edu"],
              },
            },
          }),
    });

    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchedUrls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/__prozen/history")) {
        return Response.json(makeHistory());
      }
      if (url.includes("/__prozen/revisions/%40working")) {
        return Response.json({
          revision: {
            id: "@working",
            parentId: "rev_0",
            branchId: "main",
            pass1VersionId: "p1_1",
            kind: "working",
            authors: ["alice@uni.edu"],
            message: "Working copy (uncommitted)",
            stats: { filesChanged: 1, linesAdded: 2, linesRemoved: 1 },
            restoredFrom: null,
            createdAt: "2026-12-11T00:01:00Z",
          },
          files: { "paper.qmd": "# Title\n\nLive edited prose.\nExtra line.\n" },
          diffs: [
            {
              file: "paper.qmd",
              added: 2,
              removed: 1,
              unifiedDiff: "--- a/paper.qmd\n+++ b/paper.qmd\n@@ -1,3 +1,4 @@\n # Title\n \n-Old prose.\n+Live edited prose.\n+Extra line.",
            },
          ],
        } satisfies RelayRevisionDetail);
      }
      if (url.endsWith("/__prozen/checkpoints")) {
        committed = true;
        return Response.json({ ok: true });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const panel = new ProzenHistoryPanel({
      basePath: "/s/paper-wc",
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
      onPreviewSnapshot: () => {},
      onExitPreview: () => {},
      onSwitchBranch: () => {},
    });

    panel.open();
    await panel.refresh();

    // Working copy row appears at top of Branch timeline
    const wcRow = panel.drawerEl.querySelector<HTMLElement>('.prozen-rev-item.is-working-copy[data-rev-id="@working"]')!;
    expect(wcRow).not.toBeNull();
    expect(wcRow.textContent).toContain("Working copy (uncommitted)");
    expect(wcRow.textContent).toContain("+2/-1 · 1 file");
    expect(wcRow.textContent).toContain("paper.qmd");

    // Clicking opens live unified diff via @working?branch=main and renders "Save checkpoint"
    await panel.selectRevision("@working");
    expect(fetchedUrls.some((u) => u === "GET /s/paper-wc/__prozen/revisions/%40working?branch=main")).toBe(true);
    const detailEl = panel.drawerEl.querySelector<HTMLElement>('.prozen-inline-detail[data-detail-for="@working"]')!;
    expect(detailEl).not.toBeNull();
    expect(detailEl.textContent).toContain("+Live edited prose.");
    expect(detailEl.querySelector(".prozen-detail-save-checkpoint-btn")).not.toBeNull();
    expect(detailEl.querySelector(".prozen-detail-restore-btn")).toBeNull();

    // Also visible in Graph view!
    panel.setViewMode("graph");
    expect(panel.drawerEl.querySelector('.prozen-rev-item.is-working-copy[data-rev-id="@working"]')).not.toBeNull();
    panel.setViewMode("timeline");

    // Clicking "Save checkpoint" promotes working copy to named checkpoint and clears the working row
    await panel.saveCheckpoint("Saved working edits");
    expect(panel.drawerEl.querySelector('.prozen-rev-item.is-working-copy')).toBeNull();
    expect(panel.drawerEl.textContent).toContain("Saved working edits");

    panel.destroy();
  });

  test("ProzenClient mounts History & Branching UI in local mode when VCS capabilities are advertised and switches branches via /__prozen/switch-branch", async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    let failNextSwitch = false;
    let currentBranch = "main";

    const branches = [
      {
        id: "main",
        name: "main",
        baseRevisionId: "aaa111222333",
        headRevisionId: "aaa111222333",
        pass1VersionId: "local",
        createdBy: "Author",
        createdAt: "2026-12-16T00:00:00Z",
        status: "active" as const,
      },
      {
        id: "alt-draft",
        name: "alt-draft",
        baseRevisionId: "aaa111222333",
        headRevisionId: "bbb444555666",
        pass1VersionId: "local",
        createdBy: "Author",
        createdAt: "2026-12-16T00:05:00Z",
        status: "active" as const,
      },
    ];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/__prozen/history")) {
        return Response.json({
          sessionId: "local-git",
          rootFile: "paper.qmd",
          branches,
          revisions: [
            {
              id: "aaa111222333",
              parentId: null,
              branchId: "main",
              pass1VersionId: "local",
              kind: "publish",
              authors: ["Author"],
              message: "Base commit",
              stats: { filesChanged: 1, linesAdded: 3, linesRemoved: 0 },
              restoredFrom: null,
              createdAt: "2026-12-16T00:00:00Z",
            },
            {
              id: "bbb444555666",
              parentId: "aaa111222333",
              branchId: "alt-draft",
              pass1VersionId: "local",
              kind: "named",
              authors: ["Author"],
              message: "Alt draft commit",
              stats: { filesChanged: 1, linesAdded: 2, linesRemoved: 1 },
              restoredFrom: null,
              createdAt: "2026-12-16T00:05:00Z",
            },
          ],
        } satisfies RelayHistoryPayload);
      }
      if (url.endsWith("/__prozen/switch-branch") && method === "POST") {
        if (failNextSwitch) {
          return Response.json({ error: "Working tree has uncommitted git changes" }, { status: 400 });
        }
        const parsed = JSON.parse(body ?? "{}") as { branchId: string };
        currentBranch = parsed.branchId;
        return Response.json({
          ok: true,
          branchId: currentBranch,
          branches,
          resyncTriggered: false,
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    try {
      const manifest: PreviewManifest = {
        version: MANIFEST_VERSION,
        rootFile: "paper.qmd",
        projectDir: "/tmp/local-vcs",
        docDir: "/tmp/local-vcs",
        renderedAt: "2026-12-16T00:00:00Z",
        watchedFiles: ["paper.qmd"],
        regions: {},
        cells: {},
        inlines: {},
        xrefs: {},
        citations: {},
      };

      installDom("<!doctype html><html><head></head><body><main><p>Local VCS doc</p></main></body></html>");
      const client = new ProzenClient({ autoConnect: false });

      // 1. Before VCS capabilities arrive (plain local mode), History button is hidden
      client.handleMessage({
        type: "connected",
        manifest,
        syncing: false,
        rendering: false,
        editors: [],
        browserEdit: true,
        crdt: true,
        mode: "local",
      });
      const historyBtn = document.querySelector<HTMLButtonElement>(".prozen-history-btn")!;
      expect(historyBtn.style.display).toBe("none");

      // 2. When local ProzenServer advertises VCS capabilities, History button & drawer mount
      client.handleMessage({
        type: "connected",
        manifest,
        syncing: false,
        rendering: false,
        editors: [],
        browserEdit: true,
        crdt: true,
        mode: "local",
        branchId: "main",
        branches,
        capabilities: {
          canEdit: true,
          canComment: true,
          canResync: true,
          canFullRender: true,
          canCheckpoint: true,
          canRollback: true,
          canBranch: true,
          canViewHistory: true,
          canViewAllBranches: true,
          allowedBranches: "all",
        },
      });
      expect(historyBtn.style.display).not.toBe("none");
      expect(historyBtn.textContent).toBe("History");
      // Local controls stay visible alongside History!
      expect(document.querySelector<HTMLButtonElement>(".prozen-resync-btn")!.style.display).not.toBe("none");
      expect(document.querySelector<HTMLButtonElement>(".prozen-scroll-btn")!.style.display).not.toBe("none");

      // Open drawer -> identity row stays hidden in local mode
      historyBtn.click();
      await new Promise((r) => setTimeout(r, 20));
      const identityRow = document.querySelector<HTMLElement>(".prozen-history-identity-row")!;
      expect(identityRow.style.display).toBe("none");

      // 3. Switching branch in local mode sends POST /__prozen/switch-branch and updates pill label
      const branchSelect = document.querySelector<HTMLSelectElement>(".prozen-branch-select")!;
      branchSelect.value = "alt-draft";
      branchSelect.dispatchEvent(new window.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));

      expect(calls.some((c) => c.url === "/__prozen/switch-branch" && c.method === "POST")).toBe(true);
      expect(historyBtn.textContent).toBe("History (alt-draft)");

      // 4. Failed switch (e.g. dirty working tree) surfaces error toast and reverts select back to alt-draft
      failNextSwitch = true;
      branchSelect.value = "main";
      branchSelect.dispatchEvent(new window.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 30));

      expect(branchSelect.value).toBe("alt-draft");
      expect(document.querySelector<HTMLElement>(".prozen-toast")!.textContent).toContain(
        "uncommitted git changes",
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
