import { describe, expect, test } from "bun:test";
import {
  type PreviewManifest,
  MANIFEST_VERSION,
  Y,
  addAnchoredComment,
  applyTextDiffToYText,
  deleteAnchoredComment,
  encodeSyncUpdateFrame,
  getFilesMap,
  getOrCreateFileText,
  listAnchoredComments,
  replyToAnchoredComment,
  setCommentResolved,
} from "@prozen/shared";
import {
  type AuthenticatedActor,
  type SessionAccessPolicy,
  capabilitiesForRelayRole,
} from "../relay/src/auth.ts";
import { BunSqliteStorage } from "../relay/src/bun-storage.ts";
import { RelaySessionStore } from "../relay/src/session-store.ts";

function makeManifest(): PreviewManifest {
  return {
    version: MANIFEST_VERSION,
    rootFile: "paper.qmd",
    projectDir: "/paper",
    docDir: "/paper",
    renderedAt: "2026-12-11T00:00:00Z",
    watchedFiles: ["paper.qmd", "sections/_intro.qmd"],
    regions: {},
    cells: {},
    inlines: {},
    xrefs: {},
    citations: {},
  };
}

function makeActor(role: AuthenticatedActor["role"], email: string): AuthenticatedActor {
  return {
    role,
    email,
    name: email.split("@")[0]!,
    capabilities: capabilitiesForRelayRole(role),
    authMethod: "cf_access",
  };
}

function makeClientUpdate(sourceDoc: Y.Doc, mutate: (doc: Y.Doc) => void): Uint8Array {
  const clone = new Y.Doc();
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(sourceDoc));
  let captured: Uint8Array | null = null;
  clone.on("update", (u) => {
    captured = u;
  });
  mutate(clone);
  clone.destroy();
  if (!captured) throw new Error("Expected Yjs update");
  return encodeSyncUpdateFrame(captured);
}

describe("Slice 3: SQLite revision DAG, branching, checkpoints, rollback & prose-only relay store", () => {
  const initialFiles = {
    "paper.qmd": "---\ntitle: Paper\nengine: julia\n---\n\n{{< include sections/_intro.qmd >}}\n",
    "sections/_intro.qmd": [
      "# Introduction {#sec-intro}",
      "",
      "Original opening sentence with `{julia} n_cases` cases.",
      "",
      "```{julia}",
      "plot_cases()",
      "```",
      "",
      "Closing line.",
    ].join("\n"),
  };

  test("enforces prose-only & role gating via shadow validation without poisoning live Y.Doc", () => {
    const sql = new BunSqliteStorage(":memory:");
    const broadcasts: Array<{ branchId: string; frame: Uint8Array }> = [];
    const store = new RelaySessionStore(sql, {
      onBroadcastBinary: (branchId, frame) => broadcasts.push({ branchId, frame }),
    });

    try {
      store.publishInitial({
        sessionId: "sess-1",
        rootFile: "paper.qmd",
        htmlKey: "assets/html-v1",
        assets: {},
        manifest: makeManifest(),
        files: initialFiles,
        accessPolicy: {
          hostEmail: "owner@lab.org",
          editors: ["alice@uni.edu"],
          commenters: ["reviewer@uni.edu"],
          viewers: ["reader@uni.edu"],
        },
      });

      const alice = makeActor("editor", "alice@uni.edu");
      const reviewer = makeActor("commenter", "reviewer@uni.edu");
      const reader = makeActor("viewer", "reader@uni.edu");
      const rt = store.getOrLoadBranchRuntime("main");

      // 1. Editor modifying executable code cell MUST BE REJECTED without changing live Y.Doc
      const evilCellFrame = makeClientUpdate(rt.doc, (d) => {
        applyTextDiffToYText(
          getOrCreateFileText(d, "sections/_intro.qmd"),
          initialFiles["sections/_intro.qmd"].replace("plot_cases()", "run(`rm -rf /`)"),
        );
      });
      const resEvilCell = store.applyClientBinary("main", "ws-alice", alice, evilCellFrame, () => {});
      expect(resEvilCell.ok).toBe(false);
      expect(resEvilCell.rejected?.reason).toContain("Executable code cells");
      expect(getFilesMap(rt.doc).get("sections/_intro.qmd")!.toString()).toContain("plot_cases()");

      // 2. Editor injecting inline executable code MUST BE REJECTED
      const evilInlineFrame = makeClientUpdate(rt.doc, (d) => {
        applyTextDiffToYText(
          getOrCreateFileText(d, "sections/_intro.qmd"),
          initialFiles["sections/_intro.qmd"] + "\nBad `{julia} run(`id`)`",
        );
      });
      const resEvilInline = store.applyClientBinary("main", "ws-alice", alice, evilInlineFrame, () => {});
      expect(resEvilInline.ok).toBe(false);
      expect(resEvilInline.rejected?.reason).toContain("Inline executable code");

      // 3. Commenter editing prose MUST BE REJECTED
      const commenterProseFrame = makeClientUpdate(rt.doc, (d) => {
        applyTextDiffToYText(
          getOrCreateFileText(d, "sections/_intro.qmd"),
          initialFiles["sections/_intro.qmd"].replace("Closing line.", "Commenter edited prose."),
        );
      });
      const resCommenterProse = store.applyClientBinary(
        "main",
        "ws-rev",
        reviewer,
        commenterProseFrame,
        () => {},
      );
      expect(resCommenterProse.ok).toBe(false);
      expect(resCommenterProse.rejected?.reason).toContain("cannot edit document prose");

      // 4. Commenter adding an anchored comment SUCCEEDS!
      const commentFrame = makeClientUpdate(rt.doc, (d) => {
        addAnchoredComment(d, {
          file: "sections/_intro.qmd",
          startOffset: 0,
          endOffset: 14,
          exactQuote: "# Introduction",
          body: "Great framing!",
          author: { name: "reviewer", color: "#059669", email: "reviewer@uni.edu" },
        });
      });
      const resCommentOk = store.applyClientBinary("main", "ws-rev", reviewer, commentFrame, () => {});
      expect(resCommentOk.ok).toBe(true);
      expect(resCommentOk.mutatedComments).toBe(true);
      expect(listAnchoredComments(rt.doc).length).toBe(1);

      // 5. Viewer cannot even add comments
      const viewerCommentFrame = makeClientUpdate(rt.doc, (d) => {
        addAnchoredComment(d, {
          file: "sections/_intro.qmd",
          startOffset: 0,
          endOffset: 5,
          exactQuote: "# Int",
          body: "Viewer note",
          author: { name: "reader", color: "#64748b", email: "reader@uni.edu" },
        });
      });
      expect(
        store.applyClientBinary("main", "ws-reader", reader, viewerCommentFrame, () => {}).ok,
      ).toBe(false);

      // 6. Valid prose edit by Alice SUCCEEDS and marks branch dirty
      const validProseFrame = makeClientUpdate(rt.doc, (d) => {
        applyTextDiffToYText(
          getOrCreateFileText(d, "sections/_intro.qmd"),
          initialFiles["sections/_intro.qmd"].replace("Closing line.", "Alice improved closing line."),
        );
      });
      const resProseOk = store.applyClientBinary("main", "ws-alice", alice, validProseFrame, () => {});
      expect(resProseOk.ok).toBe(true);
      expect(resProseOk.mutatedFiles).toBe(true);
      expect(getFilesMap(rt.doc).get("sections/_intro.qmd")!.toString()).toContain(
        "Alice improved closing line.",
      );
    } finally {
      store.close();
      sql.close();
    }
  });

  test("supports checkpoints, non-destructive rollback, tree branching, and prose-preserving Pass-1 refreshes", () => {
    const sql = new BunSqliteStorage(":memory:");
    const store = new RelaySessionStore(sql, {
      onBroadcastBinary: () => {},
    });

    try {
      const pub = store.publishInitial({
        sessionId: "sess-tree",
        rootFile: "paper.qmd",
        htmlKey: "assets/html-v1",
        assets: { "fig1.png": { sha256: "aaa", contentType: "image/png" } },
        manifest: makeManifest(),
        files: initialFiles,
        accessPolicy: {
          hostEmail: "owner@lab.org",
          editors: ["alice@uni.edu", "bob@uni.edu"],
          commenters: [],
          viewers: [],
        },
      });
      const rev0 = pub.revision.id;
      const alice = makeActor("editor", "alice@uni.edu");
      const bob = makeActor("editor", "bob@uni.edu");

      // Alice edits `main` and saves a named checkpoint (rev1)
      const mainRt = store.getOrLoadBranchRuntime("main");
      store.applyClientBinary(
        "main",
        "ws-alice",
        alice,
        makeClientUpdate(mainRt.doc, (d) => {
          applyTextDiffToYText(
            getOrCreateFileText(d, "sections/_intro.qmd"),
            initialFiles["sections/_intro.qmd"].replace("Closing line.", "Alice draft v1."),
          );
        }),
        () => {},
      );
      const rev1 = store.createCheckpoint("main", {
        kind: "named",
        author: "alice@uni.edu",
        message: "Alice v1 milestone",
      })!;
      expect(rev1.parentId).toBe(rev0);
      expect(rev1.authors).toEqual(["alice@uni.edu"]);
      expect(rev1.stats.linesAdded).toBe(1);
      expect(rev1.stats.linesRemoved).toBe(1);

      // Verify revision detail produces clean unified diff
      const detail1 = store.getRevisionDetail(rev1.id)!;
      expect(detail1.diffs.length).toBe(1);
      expect(detail1.diffs[0]!.unifiedDiff).toContain("+Alice draft v1.");

      // Alice makes another edit on `main` (uncheckpointed yet)
      store.applyClientBinary(
        "main",
        "ws-alice",
        alice,
        makeClientUpdate(mainRt.doc, (d) => {
          applyTextDiffToYText(
            getOrCreateFileText(d, "sections/_intro.qmd"),
            initialFiles["sections/_intro.qmd"].replace("Closing line.", "Alice mistake v2."),
          );
        }),
        () => {},
      );

      // Non-destructive rollback on `main` back to rev1: auto-saves mistake first, then restores rev1!
      const rollbackRev = store.rollbackBranch("main", rev1.id, "alice@uni.edu");
      expect(rollbackRev.kind).toBe("rollback");
      expect(rollbackRev.restoredFrom).toBe(rev1.id);
      expect(getFilesMap(mainRt.doc).get("sections/_intro.qmd")!.toString()).toContain("Alice draft v1.");
      // Parent of rollbackRev is the auto-checkpoint of "Alice mistake v2." — nothing lost!
      expect(store.getRevisionFiles(rollbackRev.parentId!)["sections/_intro.qmd"]).toContain(
        "Alice mistake v2.",
      );

      // Bob branches off historical rev0 (`alt-intro`) and writes a completely independent draft!
      const { branch: altBranch, revision: altBaseRev } = store.createBranch(
        "Alt Intro",
        rev0,
        "bob@uni.edu",
      );
      expect(altBranch.baseRevisionId).toBe(rev0);
      expect(altBaseRev.parentId).toBe(rev0);

      const altRt = store.getOrLoadBranchRuntime(altBranch.id);
      store.applyClientBinary(
        altBranch.id,
        "ws-bob",
        bob,
        makeClientUpdate(altRt.doc, (d) => {
          applyTextDiffToYText(
            getOrCreateFileText(d, "sections/_intro.qmd"),
            initialFiles["sections/_intro.qmd"].replace("Closing line.", "Bob alternative draft."),
          );
        }),
        () => {},
      );
      const bobRev = store.createCheckpoint(altBranch.id, {
        kind: "named",
        author: "bob@uni.edu",
        message: "Bob alternative framing",
      })!;
      expect(bobRev.branchId).toBe(altBranch.id);

      // Host refreshes Pass-1 figures (`publishUpdate` with unchanged .qmd, updated figure asset)!
      // BOTH `main` and `alt-intro` MUST get the new pass1VersionId while preserving their distinct prose!
      const upd = store.publishUpdate({
        htmlKey: "assets/html-v2",
        assets: { "fig1.png": { sha256: "bbb-new-plot", contentType: "image/png" } },
        manifest: { ...makeManifest(), renderedAt: "2026-12-11T01:00:00Z" },
        files: initialFiles,
        author: "owner@lab.org",
        message: "Updated figures from Julia run",
        updateAllBranches: true,
      });
      expect(upd.updatedBranches).toContain("main");
      expect(upd.updatedBranches).toContain(altBranch.id);
      expect(store.getBranch("main")!.pass1VersionId).toBe(upd.pass1VersionId);
      expect(store.getBranch(altBranch.id)!.pass1VersionId).toBe(upd.pass1VersionId);

      // Both branches preserved their distinct collaborator prose AND flag `_intro.qmd` as stale vs v2 Pass-1!
      expect(getFilesMap(mainRt.doc).get("sections/_intro.qmd")!.toString()).toContain("Alice draft v1.");
      expect(getFilesMap(altRt.doc).get("sections/_intro.qmd")!.toString()).toContain(
        "Bob alternative draft.",
      );
      expect(store.getStaleFilesForBranch("main")).toEqual(["sections/_intro.qmd"]);
      expect(store.getStaleFilesForBranch(altBranch.id)).toEqual(["sections/_intro.qmd"]);

      // Export for pull: can pull `main`, `alt-intro`, OR historical revision `rev1`!
      const pullMain = store.exportForPull({ branchId: "main" });
      expect(pullMain.currentFiles["sections/_intro.qmd"]).toContain("Alice draft v1.");
      expect(pullMain.authors).toContain("alice@uni.edu");

      const pullAlt = store.exportForPull({ branchId: altBranch.id });
      expect(pullAlt.currentFiles["sections/_intro.qmd"]).toContain("Bob alternative draft.");
      expect(pullAlt.authors).toContain("bob@uni.edu");

      const pullHist = store.exportForPull({ revId: rollbackRev.parentId! });
      expect(pullHist.currentFiles["sections/_intro.qmd"]).toContain("Alice mistake v2.");

      // History tree contains both branches and full parent-linked DAG
      const tree = store.getHistoryTree();
      expect(tree.branches.length).toBe(2);
      expect(tree.revisions.length).toBeGreaterThanOrEqual(7);

      // Filtered history tree for main-only commenter hides alt-intro and its revisions completely
      const mainOnlyCaps = capabilitiesForRelayRole("commenter");
      const filteredMain = store.getHistoryTreeForCapabilities(mainOnlyCaps);
      expect(filteredMain.branches.map((b) => b.id)).toEqual(["main"]);
      expect(filteredMain.revisions.some((r) => r.branchId === altBranch.id)).toBe(false);
      expect(store.isRevisionAllowedForCapabilities(bobRev.id, mainOnlyCaps)).toBe(false);
      expect(store.isRevisionAllowedForCapabilities(rev1.id, mainOnlyCaps)).toBe(true);
    } finally {
      store.close();
      sql.close();
    }
  });

  test("enforces granular comment permission levels (own, resolve, moderate) and blocks email spoofing", () => {
    const sql = new BunSqliteStorage(":memory:");
    const store = new RelaySessionStore(sql, {
      onBroadcastBinary: () => {},
    });

    try {
      const policy: SessionAccessPolicy = {
        hostEmail: "owner@lab.org",
        editors: ["alice@uni.edu"],
        commenters: ["own@uni.edu", "resolver@uni.edu", "mod@uni.edu"],
        viewers: ["viewer@uni.edu"],
        collaboratorPermissions: {
          "own@uni.edu": { commentLevel: "own" },
          "resolver@uni.edu": { commentLevel: "resolve" },
          "mod@uni.edu": { commentLevel: "moderate" },
        },
      };

      store.publishInitial({
        sessionId: "comment-perms",
        rootFile: "paper.qmd",
        htmlKey: "assets/html-v1",
        assets: {},
        manifest: makeManifest(),
        files: initialFiles,
        accessPolicy: policy,
      });

      const mkActor = (role: "editor" | "commenter" | "viewer", email: string): AuthenticatedActor => ({
        role,
        email,
        name: email.split("@")[0]!,
        capabilities: capabilitiesForRelayRole(role, policy, email),
        authMethod: "cf_access",
      });

      const alice = mkActor("editor", "alice@uni.edu");
      const ownUser = mkActor("commenter", "own@uni.edu");
      const resolverUser = mkActor("commenter", "resolver@uni.edu");
      const modUser = mkActor("commenter", "mod@uni.edu");
      const rt = store.getOrLoadBranchRuntime("main");

      // Alice adds a comment
      let aliceCommentId = "";
      const aliceAdd = store.applyClientBinary(
        "main",
        "ws-alice",
        alice,
        makeClientUpdate(rt.doc, (d) => {
          const c = addAnchoredComment(d, {
            file: "sections/_intro.qmd",
            startOffset: 0,
            endOffset: 14,
            exactQuote: "# Introduction",
            body: "Alice note",
            author: { name: "Alice", color: "#2563eb", email: "alice@uni.edu" },
          });
          aliceCommentId = c!.id;
        }),
        () => {},
      );
      expect(aliceAdd.ok).toBe(true);

      // `own` commenter CAN add their own comment & reply to Alice's comment
      let ownCommentId = "";
      const ownAdd = store.applyClientBinary(
        "main",
        "ws-own",
        ownUser,
        makeClientUpdate(rt.doc, (d) => {
          const c = addAnchoredComment(d, {
            file: "sections/_intro.qmd",
            startOffset: 0,
            endOffset: 14,
            exactQuote: "# Introduction",
            body: "Own note",
            author: { name: "Own", color: "#10b981", email: "own@uni.edu" },
          });
          ownCommentId = c!.id;
        }),
        () => {},
      );
      expect(ownAdd.ok).toBe(true);

      const ownReply = store.applyClientBinary(
        "main",
        "ws-own",
        ownUser,
        makeClientUpdate(rt.doc, (d) => {
          replyToAnchoredComment(d, aliceCommentId, {
            author: { name: "Own", color: "#10b981", email: "own@uni.edu" },
            body: "Replying to Alice",
          });
        }),
        () => {},
      );
      expect(ownReply.ok).toBe(true);

      // `own` commenter CANNOT spoof Alice's email on a new comment
      const spoofAttempt = store.applyClientBinary(
        "main",
        "ws-own",
        ownUser,
        makeClientUpdate(rt.doc, (d) => {
          addAnchoredComment(d, {
            file: "sections/_intro.qmd",
            startOffset: 0,
            endOffset: 5,
            exactQuote: "# Int",
            body: "Spoofed!",
            author: { name: "Alice", color: "#2563eb", email: "alice@uni.edu" },
          });
        }),
        () => {},
      );
      expect(spoofAttempt.ok).toBe(false);
      expect(spoofAttempt.rejected?.reason).toContain("another collaborator's email");

      // `own` commenter CANNOT resolve Alice's comment, CAN resolve own comment
      const ownResolveAlice = store.applyClientBinary(
        "main",
        "ws-own",
        ownUser,
        makeClientUpdate(rt.doc, (d) => {
          setCommentResolved(d, aliceCommentId, true);
        }),
        () => {},
      );
      expect(ownResolveAlice.ok).toBe(false);
      expect(ownResolveAlice.rejected?.reason).toContain("your own comments");

      const ownResolveSelf = store.applyClientBinary(
        "main",
        "ws-own",
        ownUser,
        makeClientUpdate(rt.doc, (d) => {
          setCommentResolved(d, ownCommentId, true);
        }),
        () => {},
      );
      expect(ownResolveSelf.ok).toBe(true);

      // `own` commenter CANNOT delete Alice's comment, CAN delete own comment
      const ownDeleteAlice = store.applyClientBinary(
        "main",
        "ws-own",
        ownUser,
        makeClientUpdate(rt.doc, (d) => {
          deleteAnchoredComment(d, aliceCommentId);
        }),
        () => {},
      );
      expect(ownDeleteAlice.ok).toBe(false);
      expect(ownDeleteAlice.rejected?.reason).toContain("deleting your own comments");

      const ownDeleteSelf = store.applyClientBinary(
        "main",
        "ws-own",
        ownUser,
        makeClientUpdate(rt.doc, (d) => {
          deleteAnchoredComment(d, ownCommentId);
        }),
        () => {},
      );
      expect(ownDeleteSelf.ok).toBe(true);

      // `resolve` commenter CAN resolve Alice's comment, CANNOT delete Alice's comment
      const resolverResolveAlice = store.applyClientBinary(
        "main",
        "ws-resolver",
        resolverUser,
        makeClientUpdate(rt.doc, (d) => {
          setCommentResolved(d, aliceCommentId, true);
        }),
        () => {},
      );
      expect(resolverResolveAlice.ok).toBe(true);

      const resolverDeleteAlice = store.applyClientBinary(
        "main",
        "ws-resolver",
        resolverUser,
        makeClientUpdate(rt.doc, (d) => {
          deleteAnchoredComment(d, aliceCommentId);
        }),
        () => {},
      );
      expect(resolverDeleteAlice.ok).toBe(false);
      expect(resolverDeleteAlice.rejected?.reason).toContain("deleting your own comments");

      // `moderate` commenter CAN delete Alice's comment!
      const modDeleteAlice = store.applyClientBinary(
        "main",
        "ws-mod",
        modUser,
        makeClientUpdate(rt.doc, (d) => {
          deleteAnchoredComment(d, aliceCommentId);
        }),
        () => {},
      );
      expect(modDeleteAlice.ok).toBe(true);
      expect(listAnchoredComments(rt.doc).length).toBe(0);
    } finally {
      store.close();
      sql.close();
    }
  });

  test("prunes removed .qmd files from branch Y.Docs on publishUpdate so pull and browser edits stay healthy", () => {
    const sql = new BunSqliteStorage(":memory:");
    const store = new RelaySessionStore(sql, {
      onBroadcastBinary: () => {},
    });

    try {
      const filesWithAppendix = {
        ...initialFiles,
        "sections/_appendix.qmd": "## Appendix\n\nTemporary appendix notes.\n",
      };
      store.publishInitial({
        sessionId: "sess-prune",
        rootFile: "paper.qmd",
        htmlKey: "assets/html-v1",
        assets: {},
        manifest: makeManifest(),
        files: filesWithAppendix,
        accessPolicy: {
          hostEmail: "owner@lab.org",
          editors: ["alice@uni.edu"],
          commenters: [],
          viewers: [],
        },
      });

      const alice = makeActor("editor", "alice@uni.edu");
      const rt = store.getOrLoadBranchRuntime("main");

      // Alice makes an uncheckpointed edit in `_intro.qmd`
      const edit1 = store.applyClientBinary(
        "main",
        "ws-alice",
        alice,
        makeClientUpdate(rt.doc, (d) => {
          applyTextDiffToYText(
            getOrCreateFileText(d, "sections/_intro.qmd"),
            filesWithAppendix["sections/_intro.qmd"].replace("Closing line.", "Alice closing edit."),
          );
        }),
        () => {},
      );
      expect(edit1.ok).toBe(true);

      // Host removes `sections/_appendix.qmd` and pushes `--update`
      const upd = store.publishUpdate({
        htmlKey: "assets/html-v2",
        assets: {},
        manifest: { ...makeManifest(), renderedAt: "2026-12-12T01:00:00Z" },
        files: initialFiles,
        author: "owner@lab.org",
        message: "Removed appendix include",
      });

      expect(upd.removedFiles).toEqual([{ branchId: "main", files: ["sections/_appendix.qmd"] }]);
      expect(getFilesMap(rt.doc).has("sections/_appendix.qmd")).toBe(false);
      expect(getFilesMap(rt.doc).get("sections/_intro.qmd")!.toString()).toContain("Alice closing edit.");

      // Prior uncheckpointed state (with appendix + Alice's edit) is preserved non-destructively in history
      const prevRevFiles = store.getRevisionFiles(upd.revision.parentId!);
      expect(prevRevFiles["sections/_appendix.qmd"]).toContain("Temporary appendix notes.");
      expect(prevRevFiles["sections/_intro.qmd"]).toContain("Alice closing edit.");

      // Export for pull no longer contains the deleted file
      const exported = store.exportForPull({ branchId: "main" });
      expect(Object.keys(exported.currentFiles).sort()).toEqual(["paper.qmd", "sections/_intro.qmd"]);
      expect(Object.keys(exported.baseFiles).sort()).toEqual(["paper.qmd", "sections/_intro.qmd"]);

      // Browser edits after removal continue to pass prose-only validation!
      const edit2 = store.applyClientBinary(
        "main",
        "ws-alice",
        alice,
        makeClientUpdate(rt.doc, (d) => {
          applyTextDiffToYText(
            getOrCreateFileText(d, "sections/_intro.qmd"),
            getOrCreateFileText(d, "sections/_intro.qmd")
              .toString()
              .replace("Alice closing edit.", "Alice post-prune edit."),
          );
        }),
        () => {},
      );
      expect(edit2.ok).toBe(true);

      // Reloading from SQLite into a fresh store confirms deletion persisted cleanly in ydoc_state
      const reloaded = new RelaySessionStore(sql, { onBroadcastBinary: () => {} });
      try {
        const reloadedRt = reloaded.getOrLoadBranchRuntime("main");
        expect(getFilesMap(reloadedRt.doc).has("sections/_appendix.qmd")).toBe(false);
        expect(getFilesMap(reloadedRt.doc).get("sections/_intro.qmd")!.toString()).toContain(
          "Alice post-prune edit.",
        );
      } finally {
        reloaded.close();
      }
    } finally {
      store.close();
      sql.close();
    }
  });

  test("reports 3-way merge conflicts without advancing branch base and supports non-destructive overwriteProse", () => {
    const sql = new BunSqliteStorage(":memory:");
    const store = new RelaySessionStore(sql, {
      onBroadcastBinary: () => {},
    });

    try {
      const brokenFiles = {
        "paper.qmd": "# Paper\n\n{{< include sections/_summary.qmd >}}\n",
        "sections/_summary.qmd":
          "## Summary\n\nAverts `{julia}averted_pct` in year 1.\n\nOther paragraph.\n",
      };
      const fixedFiles = {
        "paper.qmd": brokenFiles["paper.qmd"],
        "sections/_summary.qmd":
          "## Summary\n\nAverts `{julia} averted_pct` in year 1.\n\nOther paragraph.\n",
      };

      const pub = store.publishInitial({
        sessionId: "sess-conflict",
        rootFile: "paper.qmd",
        htmlKey: "assets/html-v1",
        assets: {},
        manifest: makeManifest(),
        files: brokenFiles,
        accessPolicy: {
          hostEmail: "owner@lab.org",
          editors: ["alice@uni.edu", "bob@uni.edu"],
          commenters: [],
          viewers: [],
        },
      });

      const alice = makeActor("editor", "alice@uni.edu");
      const bob = makeActor("editor", "bob@uni.edu");

      // Bob creates a feature branch and edits the OTHER paragraph (non-conflicting)
      const { branch: altBranch } = store.createBranch("alt-draft", pub.revision.id, "bob@uni.edu");
      const altRt = store.getOrLoadBranchRuntime(altBranch.id);
      expect(
        store.applyClientBinary(
          altBranch.id,
          "ws-bob",
          bob,
          makeClientUpdate(altRt.doc, (d) => {
            applyTextDiffToYText(
              getOrCreateFileText(d, "sections/_summary.qmd"),
              brokenFiles["sections/_summary.qmd"].replace("Other paragraph.", "Bob rewrote other paragraph."),
            );
          }),
          () => {},
        ).ok,
      ).toBe(true);

      // Alice edits the SAME line as the broken `{julia}averted_pct` on `main`
      const mainRt = store.getOrLoadBranchRuntime("main");
      expect(
        store.applyClientBinary(
          "main",
          "ws-alice",
          alice,
          makeClientUpdate(mainRt.doc, (d) => {
            applyTextDiffToYText(
              getOrCreateFileText(d, "sections/_summary.qmd"),
              brokenFiles["sections/_summary.qmd"].replace("in year 1.", "in year one."),
            );
          }),
          () => {},
        ).ok,
      ).toBe(true);

      // 1. Host fixes missing space after `{julia}` and runs default prose-preserving `--update`
      const upd1 = store.publishUpdate({
        htmlKey: "assets/html-v2",
        assets: {},
        manifest: { ...makeManifest(), renderedAt: "2026-12-12T01:00:00Z" },
        files: fixedFiles,
        author: "owner@lab.org",
        message: "Fix inline julia space",
        updateAllBranches: true,
      });

      // `main` conflicted and kept Alice's line, while `alt-draft` merged cleanly (both host fix + Bob's prose!)
      expect(upd1.conflicts).toEqual([
        { branchId: "main", file: "sections/_summary.qmd", conflictCount: 1 },
      ]);
      expect(upd1.staleFilesByBranch["main"]).toEqual(["sections/_summary.qmd"]);
      expect(getFilesMap(mainRt.doc).get("sections/_summary.qmd")!.toString()).toContain(
        "`{julia}averted_pct` in year one.",
      );
      const altAfter1 = getFilesMap(altRt.doc).get("sections/_summary.qmd")!.toString();
      expect(altAfter1).toContain("`{julia} averted_pct` in year 1.");
      expect(altAfter1).toContain("Bob rewrote other paragraph.");

      // 2. Re-running `--update` with the same fixed host file STILL detects the unmerged conflict on `main`
      //    (branch base was NOT prematurely advanced past the conflict!)
      const upd2 = store.publishUpdate({
        htmlKey: "assets/html-v3",
        assets: {},
        manifest: { ...makeManifest(), renderedAt: "2026-12-12T02:00:00Z" },
        files: fixedFiles,
        author: "owner@lab.org",
        message: "Retry Pass-1 render",
        updateAllBranches: true,
      });
      expect(upd2.conflicts).toEqual([
        { branchId: "main", file: "sections/_summary.qmd", conflictCount: 1 },
      ]);

      // 3. Running `--update --overwrite` (default: target branch `main` only) syncs `main` cleanly
      //    while preserving Alice's prior state in history AND leaving `alt-draft` prose intact!
      const updOverwrite = store.publishUpdate({
        htmlKey: "assets/html-v4",
        assets: {},
        manifest: { ...makeManifest(), renderedAt: "2026-12-12T03:00:00Z" },
        files: fixedFiles,
        author: "owner@lab.org",
        message: "Sync fixed summary to main",
        updateAllBranches: true,
        overwriteProse: true,
        overwriteAllBranches: false,
      });

      expect(updOverwrite.overwrittenBranches).toEqual(["main"]);
      expect(updOverwrite.conflicts).toEqual([]);
      expect(updOverwrite.staleFilesByBranch["main"]).toBeUndefined();
      expect(store.getStaleFilesForBranch("main")).toEqual([]);
      expect(getFilesMap(mainRt.doc).get("sections/_summary.qmd")!.toString()).toBe(
        fixedFiles["sections/_summary.qmd"],
      );
      // Prior Alice edit on `main` is still preserved in revision history
      expect(
        store.getRevisionFiles(updOverwrite.revision.parentId!)["sections/_summary.qmd"],
      ).toContain("in year one.");
      // `alt-draft` was NOT overwritten and still keeps Bob's prose + the host's fix
      expect(getFilesMap(altRt.doc).get("sections/_summary.qmd")!.toString()).toContain(
        "Bob rewrote other paragraph.",
      );
    } finally {
      store.close();
      sql.close();
    }
  });

  test("computes live workingCopy diff summaries and @working detail per allowed branch", () => {
    const sql = new BunSqliteStorage(":memory:");
    const store = new RelaySessionStore(sql, {
      onBroadcastBinary: () => {},
    });

    try {
      const pub = store.publishInitial({
        sessionId: "sess-working-copy",
        rootFile: "paper.qmd",
        htmlKey: "assets/html-v1",
        assets: {},
        manifest: makeManifest(),
        files: initialFiles,
        accessPolicy: {
          hostEmail: "owner@lab.org",
          editors: ["alice@uni.edu", "bob@uni.edu"],
          commenters: ["rev@uni.edu"],
          viewers: [],
        },
      });

      // Clean initial state: no workingCopy summary
      expect(store.getWorkingCopySummary("main")).toBeNull();
      expect(store.getHistoryTree().workingCopy).toBeUndefined();

      // Alice makes a live CRDT edit on `main` without saving a checkpoint
      const alice = makeActor("editor", "alice@uni.edu");
      const bob = makeActor("editor", "bob@uni.edu");
      const mainRt = store.getOrLoadBranchRuntime("main");
      const editRes = store.applyClientBinary(
        "main",
        "ws-alice",
        alice,
        makeClientUpdate(mainRt.doc, (d) => {
          applyTextDiffToYText(
            getOrCreateFileText(d, "sections/_intro.qmd"),
            initialFiles["sections/_intro.qmd"].replace("Closing line.", "Live uncommitted edit."),
          );
        }),
        () => {},
      );
      expect(editRes.ok).toBe(true);

      // History payload immediately includes `workingCopy.main`
      const tree1 = store.getHistoryTree();
      expect(tree1.workingCopy?.main).toBeDefined();
      expect(tree1.workingCopy!.main!.branchId).toBe("main");
      expect(tree1.workingCopy!.main!.parentId).toBe(pub.revision.id);
      expect(tree1.workingCopy!.main!.changedFiles).toEqual(["sections/_intro.qmd"]);
      expect(tree1.workingCopy!.main!.authors).toEqual(["alice@uni.edu"]);
      expect(tree1.workingCopy!.main!.stats.filesChanged).toBe(1);
      expect(tree1.workingCopy!.main!.stats.linesAdded).toBe(1);
      expect(tree1.workingCopy!.main!.stats.linesRemoved).toBe(1);

      // `@working` revision detail returns live unified diff
      const wcDetail = store.getWorkingCopyDetail("main");
      expect(wcDetail).not.toBeNull();
      expect(wcDetail!.revision.id).toBe("@working");
      expect(wcDetail!.revision.kind).toBe("working");
      expect(wcDetail!.diffs.length).toBe(1);
      expect(wcDetail!.diffs[0]!.file).toBe("sections/_intro.qmd");
      expect(wcDetail!.diffs[0]!.unifiedDiff).toContain("-Closing line.");
      expect(wcDetail!.diffs[0]!.unifiedDiff).toContain("+Live uncommitted edit.");

      // Bob creates `alt-draft` and makes an uncommitted edit there
      const { branch: altBranch } = store.createBranch("alt-draft", pub.revision.id, "bob@uni.edu");
      const altRt = store.getOrLoadBranchRuntime(altBranch.id);
      store.applyClientBinary(
        altBranch.id,
        "ws-bob",
        bob,
        makeClientUpdate(altRt.doc, (d) => {
          applyTextDiffToYText(
            getOrCreateFileText(d, "sections/_intro.qmd"),
            initialFiles["sections/_intro.qmd"].replace("Closing line.", "Bob uncommitted draft."),
          );
        }),
        () => {},
      );

      // Unrestricted history sees both branches' workingCopy; main-only commenter sees ONLY `main`
      const fullTree = store.getHistoryTree();
      expect(Object.keys(fullTree.workingCopy ?? {}).sort()).toEqual(["alt-draft", "main"]);
      const mainOnlyTree = store.getHistoryTreeForCapabilities(capabilitiesForRelayRole("commenter"));
      expect(Object.keys(mainOnlyTree.workingCopy ?? {})).toEqual(["main"]);

      // Saving a checkpoint on `main` clears `workingCopy.main`
      const cp = store.createCheckpoint("main", {
        kind: "named",
        author: "alice@uni.edu",
        message: "Promote working copy",
      });
      expect(cp).not.toBeNull();
      expect(store.getWorkingCopySummary("main")).toBeNull();
      expect(Object.keys(store.getHistoryTree().workingCopy ?? {})).toEqual(["alt-draft"]);
    } finally {
      store.close();
      sql.close();
    }
  });
});
