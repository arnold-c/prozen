import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  Y,
  addAnchoredComment,
  applyTextDiffToYText,
  CRDT_MSG_SYNC,
  decoding,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encoding,
  getOrCreateFileText,
  syncProtocol,
} from "@prozen/shared";
import {
  collectReferencedPass1Assets,
  fetchRelayLog,
  findPublishedSession,
  formatAccessPolicySummary,
  formatRevisionTreeAscii,
  formatSessionListTable,
  getRelayAccess,
  listRelaySessions,
  parseBranchScopeSpec,
  parseCollaboratorGrantSpec,
  parseCommentLevelSpec,
  parseExpiresSpec,
  planReplaySteps,
  publishToRelay,
  pullAllBranchesFromRelay,
  pullFromRelay,
  resetRelayData,
  restoreRelaySession,
  revokeRelaySession,
  sanitizeVcsBranchName,
  updateRelayAccess,
  updateRelaySession,
} from "../cli/src/relay-client.ts";
import { BunRelayServer } from "../relay/src/bun-server.ts";

let activeRelay: BunRelayServer | null = null;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  activeRelay?.close();
  activeRelay = null;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures
    }
  }
});

async function connectTokenWs(url: string, token: string): Promise<{
  doc: Y.Doc;
  ws: WebSocket;
  close: () => void;
}> {
  const doc = new Y.Doc();
  const REMOTE = Symbol("remote");
  const ws = new WebSocket(`${url}&token=${encodeURIComponent(token)}`);
  ws.binaryType = "arraybuffer";

  doc.on("update", (u, origin) => {
    if (origin === REMOTE) return;
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(encodeSyncUpdateFrame(u));
    }
  });

  let resolveReady!: () => void;
  const ready = new Promise<void>((r) => {
    resolveReady = r;
  });

  ws.addEventListener("open", () => {
    ws.send(JSON.stringify({ type: "hello", role: "browser", crdt: true }));
  });

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") {
      const msg = JSON.parse(ev.data) as { type: string };
      if (msg.type === "connected") {
        ws.send(encodeSyncStep1Frame(doc));
      }
      return;
    }
    const bytes = new Uint8Array(ev.data as ArrayBuffer);
    const dec = decoding.createDecoder(bytes);
    if (decoding.readVarUint(dec) === CRDT_MSG_SYNC) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, CRDT_MSG_SYNC);
      const sub = syncProtocol.readSyncMessage(dec, enc, doc, REMOTE);
      if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
      if (sub === syncProtocol.messageYjsSyncStep2) resolveReady();
    }
  });

  await Promise.race([
    ready,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error("WS connect timeout")), 3000)),
  ]);

  return {
    doc,
    ws,
    close: () => {
      ws.close();
      doc.destroy();
    },
  };
}

describe("Slice 5: CLI publish, pull, log, and revoke commands", () => {
  test("collectReferencedPass1Assets allowlists only referenced files + CSS url() assets and rewrites ../ safely", async () => {
    const repoRoot = makeTempDir("prozen-assets-");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    const docDir = join(repoRoot, "paper");
    mkdirSync(join(docDir, "figs"), { recursive: true });
    mkdirSync(join(docDir, "styles", "fonts"), { recursive: true });
    mkdirSync(join(repoRoot, "shared"), { recursive: true });

    writeFileSync(join(docDir, "figs", "plot.svg"), "<svg>v1</svg>");
    writeFileSync(join(repoRoot, "shared", "banner.png"), "PNGDATA");
    writeFileSync(
      join(docDir, "styles", "theme.css"),
      `@font-face { src: url("fonts/icon.woff2") format("woff2"); }`,
    );
    writeFileSync(join(docDir, "styles", "fonts", "icon.woff2"), "WOFF2DATA");
    // Unreferenced secrets that must NEVER be bundled
    writeFileSync(join(docDir, ".env"), "SECRET=123");
    writeFileSync(join(repoRoot, "secrets.txt"), "TOP_SECRET");

    const html = `<html><head>
      <link rel="stylesheet" href="styles/theme.css" />
    </head><body>
      <img src="./figs/plot.svg" />
      <img src="../shared/banner.png?v=1" />
      <a href="https://example.com/external.png">ext</a>
    </body></html>`;

    const res = await collectReferencedPass1Assets(html, {
      cacheDir: null,
      docDir,
      projectDir: docDir,
      serveRoot: repoRoot,
    });

    const keys = Object.keys(res.assets).sort();
    expect(keys).toEqual([
      "__ext/shared/banner.png",
      "figs/plot.svg",
      "styles/fonts/icon.woff2",
      "styles/theme.css",
    ]);
    expect(res.html).toContain('src="__ext/shared/banner.png?v=1"');
    expect(res.html).not.toContain("../shared/banner.png");
    expect(keys.join(",")).not.toContain(".env");
    expect(keys.join(",")).not.toContain("secrets.txt");

    // Verify parseExpiresSpec
    const iso = parseExpiresSpec("24h", 1_700_000_000_000);
    expect(Date.parse(iso)).toBe(1_700_000_000_000 + 24 * 3600 * 1000);
  });

  test("full publish -> collaborate -> update -> log -> dry-run pull -> 3-way merge pull -> revoke round-trip", async () => {
    const repoRoot = makeTempDir("prozen-cli-e2e-");
    const configDir = makeTempDir("prozen-cfg-");
    mkdirSync(join(repoRoot, ".git"), { recursive: true });
    const docDir = join(repoRoot, "paper");
    mkdirSync(join(docDir, "figs"), { recursive: true });

    const paperPath = join(docDir, "paper.qmd");
    const introPath = join(docDir, "intro.qmd");
    const htmlPath = join(docDir, "paper.html");
    const figPath = join(docDir, "figs", "plot.svg");

    const initialPaper = [
      "---",
      "title: Study",
      "---",
      "",
      "# Overview",
      "",
      "Host original overview paragraph.",
      "",
      "{{< include intro.qmd >}}",
      "",
      "```{julia}",
      "run_model(42)",
      "```",
      "",
    ].join("\n");

    const initialIntro = [
      "## Introduction",
      "",
      "Collaborator editable intro paragraph.",
      "",
    ].join("\n");

    writeFileSync(paperPath, initialPaper);
    writeFileSync(introPath, initialIntro);
    writeFileSync(figPath, "<svg>PLOT_V1</svg>");
    writeFileSync(docDir + "/.env", "DO_NOT_LEAK=1");
    writeFileSync(
      htmlPath,
      `<html><head><title>Study</title></head><body><main><h1>Overview</h1><img src="figs/plot.svg" /></main></body></html>`,
    );

    const hostToken = "host-cli-relay-secret-token";
    const relay = new BunRelayServer({
      port: 0,
      auth: { hostSecret: hostToken, hostEmail: "host@lab.org" },
      clientAssets: {
        clientJs: "/* js */",
        clientCss: "/* css */",
        katexCss: "/* katex */",
        getKatexFont: () => null,
      },
    });
    activeRelay = relay;

    // 0. Running `prozen update` before publishing fails with a clear message pointing to `prozen publish`
    await expect(
      updateRelaySession({
        target: paperPath,
        relay: { relayUrl: relay.url, hostToken },
        reuseHtmlPath: htmlPath,
        configDir,
      }),
    ).rejects.toThrow(/No published session found.*prozen publish/s);

    // 1. Initial publish
    const pub1 = await publishToRelay({
      docPath: paperPath,
      relay: { relayUrl: relay.url, hostToken },
      reuseHtmlPath: htmlPath,
      generateTokens: true,
      access: { hostEmail: "host@lab.org", editors: [], commenters: [], viewers: [] },
      message: "Initial draft",
      configDir,
    });
    expect(pub1.mode).toBe("created");
    expect(pub1.totalAssets).toBe(1);
    expect(pub1.uploadedAssets).toBe(1);
    expect(pub1.watchedFiles.sort()).toEqual(["intro.qmd", "paper.qmd"]);
    expect(pub1.editUrl).toBeDefined();
    expect(findPublishedSession(paperPath, configDir)?.sessionId).toBe(pub1.sessionId);

    // 1b. Re-running `prozen publish` without `--new` fails and points to `prozen update` or `--new`
    await expect(
      publishToRelay({
        docPath: paperPath,
        relay: { relayUrl: relay.url, hostToken },
        reuseHtmlPath: htmlPath,
        configDir,
      }),
    ).rejects.toThrow(/already has an active published session.*prozen update.*--new/s);

    // Passing an existing explicit sessionId to `publishToRelay` also fails cleanly
    await expect(
      publishToRelay({
        docPath: paperPath,
        sessionId: pub1.sessionId,
        relay: { relayUrl: relay.url, hostToken },
        reuseHtmlPath: htmlPath,
        configDir,
      }),
    ).rejects.toThrow(/already exists.*prozen update/s);

    // Even with a fresh local configDir, the relay rejects `mode: "create"` on an existing session (409)
    const emptyCfgDir = makeTempDir("prozen-empty-cfg-");
    await expect(
      publishToRelay({
        docPath: paperPath,
        sessionId: pub1.sessionId,
        relay: { relayUrl: relay.url, hostToken },
        reuseHtmlPath: htmlPath,
        configDir: emptyCfgDir,
      }),
    ).rejects.toThrow(/409.*already exists/);

    const editToken = new URL(pub1.editUrl!).searchParams.get("token")!;

    // Verify allowlisted plot is served while unallowlisted .env is 404
    const plotRes = await fetch(
      `${relay.url}/s/${pub1.sessionId}/assets/figs/plot.svg?token=${encodeURIComponent(editToken)}`,
    );
    expect(plotRes.status).toBe(200);
    expect(await plotRes.text()).toBe("<svg>PLOT_V1</svg>");
    const envRes = await fetch(
      `${relay.url}/s/${pub1.sessionId}/assets/.env?token=${encodeURIComponent(editToken)}`,
    );
    expect(envRes.status).toBe(404);

    // 2. Collaborator edits `intro.qmd`, adds a comment, checkpoints, and branches off rev0
    const wsUrl = `${relay.url.replace("http://", "ws://")}/s/${pub1.sessionId}/__prozen/ws?branch=main`;
    const collab = await connectTokenWs(wsUrl, editToken);
    try {
      applyTextDiffToYText(
        getOrCreateFileText(collab.doc, "intro.qmd"),
        initialIntro.replace(
          "Collaborator editable intro paragraph.",
          "Collaborator refined intro paragraph with clearer framing.",
        ),
      );
      addAnchoredComment(collab.doc, {
        file: "intro.qmd",
        startOffset: 0,
        endOffset: 15,
        exactQuote: "## Introduction",
        body: "Should we add a citation here?",
        author: { name: "Coauthor", color: "#2563eb" },
      });
      await new Promise((r) => setTimeout(r, 80));

      const cpRes = await fetch(
        `${relay.url}/s/${pub1.sessionId}/__prozen/checkpoints?token=${encodeURIComponent(editToken)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ branchId: "main", message: "Tightened intro" }),
        },
      );
      expect(cpRes.status).toBe(200);

      const brRes = await fetch(
        `${relay.url}/s/${pub1.sessionId}/__prozen/branches?token=${encodeURIComponent(editToken)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "alt-draft", fromRevId: pub1.revision.id }),
        },
      );
      expect(brRes.status).toBe(201);
    } finally {
      collab.close();
    }

    // 3. Host updates figure via `prozen update` -> new figure uploaded, collaborator prose preserved!
    writeFileSync(figPath, "<svg>PLOT_V2_UPDATED</svg>");
    const pub2 = await updateRelaySession({
      target: paperPath,
      relay: { relayUrl: relay.url, hostToken },
      reuseHtmlPath: htmlPath,
      message: "Refreshed plots",
      configDir,
    });
    expect(pub2.mode).toBe("updated");
    expect(pub2.sessionId).toBe(pub1.sessionId);
    expect(pub2.updatedBranches?.sort()).toEqual(["alt-draft", "main"]);

    const plotV2 = await fetch(
      `${relay.url}/s/${pub1.sessionId}/assets/figs/plot.svg?token=${encodeURIComponent(editToken)}`,
    );
    expect(await plotV2.text()).toBe("<svg>PLOT_V2_UPDATED</svg>");

    // Re-running `prozen update` targeting by sessionId directly deduplicates asset upload (`skippedAssets === 1`)
    const pub3 = await updateRelaySession({
      target: pub1.sessionId,
      relay: { relayUrl: relay.url, hostToken },
      reuseHtmlPath: htmlPath,
      configDir,
    });
    expect(pub3.sessionId).toBe(pub1.sessionId);
    expect(pub3.uploadedAssets).toBe(0);
    expect(pub3.skippedAssets).toBe(1);

    // 4. `prozen log` + ASCII tree
    const history = await fetchRelayLog({
      target: paperPath,
      relay: { hostToken },
      configDir,
    });
    expect(history.branches.map((b) => b.id).sort()).toEqual(["alt-draft", "main"]);
    const tree = formatRevisionTreeAscii(history);
    expect(tree).toContain(`Session: ${pub1.sessionId}`);
    expect(tree).toContain("[main]");
    expect(tree).toContain("[alt-draft]");
    expect(tree).toContain("Tightened intro");

    // 5. Host makes a concurrent local prose edit in `paper.qmd`, then runs `--dry-run` pull
    writeFileSync(
      paperPath,
      initialPaper.replace(
        "Host original overview paragraph.",
        "Host updated overview locally while collaborators worked.",
      ),
    );

    const dryPull = await pullFromRelay({
      target: paperPath,
      relay: { hostToken },
      dryRun: true,
      configDir,
    });
    expect(dryPull.wroteFiles).toBe(false);
    expect(dryPull.changedFiles).toEqual(["intro.qmd"]);
    expect(dryPull.comments.length).toBe(1);
    expect(dryPull.comments[0]!.body).toBe("Should we add a citation here?");
    // Disk still untouched after dry-run
    expect(readFileSync(introPath, "utf8")).toContain("Collaborator editable intro paragraph.");

    // 6. Real `prozen pull` performs clean 3-way merge preserving BOTH host & collaborator edits!
    const realPull = await pullFromRelay({
      target: paperPath,
      relay: { hostToken },
      dryRun: false,
      configDir,
    });
    expect(realPull.wroteFiles).toBe(true);
    expect(realPull.conflictedFiles).toEqual([]);
    expect(readFileSync(introPath, "utf8")).toContain(
      "Collaborator refined intro paragraph with clearer framing.",
    );
    expect(readFileSync(paperPath, "utf8")).toContain(
      "Host updated overview locally while collaborators worked.",
    );

    // 7. Revoke session -> collaborator gets 410 Gone, local record stays marked revoked
    //    so host can still pull, inspect log, list, or restore by file path!
    const revRes = await revokeRelaySession({
      target: paperPath,
      relay: { hostToken },
      configDir,
    });
    expect(revRes.revoked).toBe(true);
    expect(findPublishedSession(paperPath, configDir)?.revoked).toBe(true);

    const afterRevoke = await fetch(
      `${relay.url}/s/${pub1.sessionId}?token=${encodeURIComponent(editToken)}`,
    );
    expect(afterRevoke.status).toBe(410);

    // Host can still pull & view log while collaborator access is revoked
    const pullWhileRevoked = await pullFromRelay({
      target: paperPath,
      relay: { hostToken },
      dryRun: true,
      configDir,
    });
    expect(pullWhileRevoked.sessionId).toBe(pub1.sessionId);

    // `prozen ls` lists the revoked session from both local registry & remote index
    const listedRevoked = await listRelaySessions({
      relay: { relayUrl: relay.url, hostToken },
      configDir,
    });
    expect(listedRevoked.remoteChecked).toBe(true);
    expect(listedRevoked.sessions.length).toBe(1);
    expect(listedRevoked.sessions[0]!.sessionId).toBe(pub1.sessionId);
    expect(listedRevoked.sessions[0]!.status).toBe("revoked");
    expect(listedRevoked.sessions[0]!.source).toBe("local+remote");
    expect(formatSessionListTable(listedRevoked.sessions)).toContain(pub1.sessionId);

    // 8. Restore session -> re-enables collaborator access with history intact
    const restRes = await restoreRelaySession({
      target: paperPath,
      relay: { hostToken },
      configDir,
    });
    expect(restRes.restored).toBe(true);
    expect(restRes.sessionId).toBe(pub1.sessionId);
    expect(findPublishedSession(paperPath, configDir)?.revoked).toBe(false);

    const afterRestore = await fetch(
      `${relay.url}/s/${pub1.sessionId}?token=${encodeURIComponent(editToken)}`,
      { redirect: "manual" },
    );
    expect([200, 302]).toContain(afterRestore.status);

    // 9. Multi-session disambiguation: creating a 2nd session for the same file forces explicit sessionId
    const pubSecond = await publishToRelay({
      docPath: paperPath,
      relay: { relayUrl: relay.url, hostToken },
      createNew: true,
      reuseHtmlPath: htmlPath,
      generateTokens: true,
      configDir,
    });
    expect(pubSecond.sessionId).not.toBe(pub1.sessionId);

    const listedBoth = await listRelaySessions({
      relay: { relayUrl: relay.url, hostToken },
      configDir,
    });
    expect(listedBoth.sessions.length).toBe(2);

    await expect(
      updateRelaySession({ target: paperPath, relay: { hostToken }, reuseHtmlPath: htmlPath, configDir }),
    ).rejects.toThrow(/Multiple Prozen sessions exist.*prozen ls/s);
    await expect(
      revokeRelaySession({ target: paperPath, relay: { hostToken }, configDir }),
    ).rejects.toThrow(/Multiple Prozen sessions exist.*prozen ls/s);
    await expect(
      restoreRelaySession({ target: paperPath, relay: { hostToken }, configDir }),
    ).rejects.toThrow(/Multiple Prozen sessions exist.*prozen ls/s);
    await expect(
      pullFromRelay({ target: paperPath, relay: { hostToken }, dryRun: true, configDir }),
    ).rejects.toThrow(/Multiple Prozen sessions exist.*prozen ls/s);

    // Passing the explicit sessionId from `prozen ls` works cleanly!
    const revSecond = await revokeRelaySession({
      target: pubSecond.sessionId,
      relay: { hostToken },
      configDir,
    });
    expect(revSecond.sessionId).toBe(pubSecond.sessionId);
    expect(revSecond.revoked).toBe(true);
  });

  test("local pullFromRelay rejects tampered code cells or unexpected files from a compromised relay", async () => {
    const docDir = makeTempDir("prozen-compromised-");
    const configDir = makeTempDir("prozen-comp-cfg-");
    const paperPath = join(docDir, "paper.qmd");
    const baseQmd = "# Paper\n\nSafe prose.\n\n```{julia}\nplot_safe()\n```\n";
    writeFileSync(paperPath, baseQmd);

    // Spin up a mock compromised relay returning a tampered code cell!
    let mode: "tampered_code" | "evil_file" = "tampered_code";
    const evilServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        if (mode === "tampered_code") {
          return Response.json({
            sessionId: "evil-sess",
            rootFile: "paper.qmd",
            branchId: "main",
            revisionId: "rev_evil",
            pass1VersionId: "p1_1",
            knitrInlineR: false,
            baseFiles: { "paper.qmd": baseQmd },
            currentFiles: {
              "paper.qmd": baseQmd.replace("plot_safe()", `run(\`rm -rf /\`)`),
            },
            authors: ["attacker@evil.com"],
            revisions: [],
            comments: [],
          });
        }
        return Response.json({
          sessionId: "evil-sess",
          rootFile: "paper.qmd",
          branchId: "main",
          revisionId: "rev_evil2",
          pass1VersionId: "p1_1",
          knitrInlineR: false,
          baseFiles: { "paper.qmd": baseQmd },
          currentFiles: {
            "paper.qmd": baseQmd,
            "../pwned.qmd": "injected",
          },
          authors: ["attacker@evil.com"],
          revisions: [],
          comments: [],
        });
      },
    });

    try {
      const relayUrl = `http://127.0.0.1:${evilServer.port}`;
      // Case 1: Tampered `{julia}` code block is rejected locally before touching disk
      await expect(
        pullFromRelay({
          target: "evil-sess",
          relay: { relayUrl, hostToken: "host-token-1234567890" },
          configDir,
        }),
      ).rejects.toThrow(/Security check failed/i);
      expect(readFileSync(paperPath, "utf8")).toBe(baseQmd);

      // Case 2: Unexpected/path-escaping file is rejected locally
      mode = "evil_file";
      await expect(
        pullFromRelay({
          target: "evil-sess",
          relay: { relayUrl, hostToken: "host-token-1234567890" },
          configDir,
        }),
      ).rejects.toThrow(/unknown file/i);
    } finally {
      evilServer.stop(true);
    }
  });

  test("pullAllBranchesFromRelay creates jj bookmarks and git branches for every remote Prozen branch", async () => {
    expect(sanitizeVcsBranchName("alt-intro")).toBe("prozen/alt-intro");
    expect(sanitizeVcsBranchName("Reviewer 2: edits..v1", "collab/")).toBe("collab/Reviewer-2-edits-v1");
    expect(sanitizeVcsBranchName("main", "")).toBe("main");

    const hostToken = "host-secret-multi-branch-123456";
    const relay = new BunRelayServer({
      port: 0,
      auth: { hostSecret: hostToken, hostEmail: "host@uni.edu" },
      clientAssets: {
        clientJs: "/* js */",
        clientCss: "/* css */",
        katexCss: "/* katex */",
        getKatexFont: () => null,
      },
    });
    activeRelay = relay;

    // Helper to seed a temp repo with a published session having `main` + `alt-draft` branches
    const setupSessionInDir = async (repoDir: string, configDir: string) => {
      const paperPath = join(repoDir, "paper.qmd");
      const htmlPath = join(repoDir, "paper.html");
      const baseQmd = "---\ntitle: Multi Branch\n---\n\nOriginal intro.\n\n```{julia}\n1 + 1\n```\n";
      writeFileSync(paperPath, baseQmd);
      writeFileSync(
        htmlPath,
        `<!DOCTYPE html><html><head></head><body><main><div class="prozen-region" data-prozen-region="0"><p>Original intro.</p></div><div class="cell" id="cell-1"></div></main></body></html>`,
      );

      const pub = await publishToRelay({
        docPath: paperPath,
        relay: { relayUrl: relay.url, hostToken },
        reuseHtmlPath: htmlPath,
        generateTokens: true,
        configDir,
      });

      const store = relay.getSessionStore(pub.sessionId)!;
      // Edit `main` branch
      const mainRt = store.getOrLoadBranchRuntime("main");
      mainRt.doc.transact(() => {
        applyTextDiffToYText(
          getOrCreateFileText(mainRt.doc, "paper.qmd"),
          baseQmd.replace("Original intro.", "Main branch revised intro."),
        );
      });
      store.createCheckpoint("main", { kind: "named", author: "Alice", message: "Main edits" });

      // Create `alt-draft` branch from the root revision with different prose
      const rootRevId = store.listRevisions()[0]!.id;
      const { branch: alt } = store.createBranch("alt-draft", rootRevId, "Bob");
      const altRt = store.getOrLoadBranchRuntime(alt.id);
      altRt.doc.transact(() => {
        applyTextDiffToYText(
          getOrCreateFileText(altRt.doc, "paper.qmd"),
          baseQmd.replace("Original intro.", "Alternative draft bold intro."),
        );
      });
      store.createCheckpoint(alt.id, { kind: "named", author: "Bob", message: "Alt draft edits" });

      return { paperPath, pub, baseQmd };
    };

    // --- Test A: Real `jj` repository (creates `prozen/main` and `prozen/alt-draft` bookmarks) ---
    if (Bun.which("jj")) {
      const jjDir = makeTempDir("prozen-pull-jj-");
      const jjCfg = makeTempDir("prozen-pull-jj-cfg-");
      expect(Bun.spawnSync(["jj", "--no-pager", "git", "init"], { cwd: jjDir }).exitCode).toBe(0);
      const jjSetup = await setupSessionInDir(jjDir, jjCfg);
      expect(
        Bun.spawnSync(["jj", "--no-pager", "describe", "-m", "base paper"], { cwd: jjDir }).exitCode,
      ).toBe(0);
      const jjBaseCommit = new TextDecoder()
        .decode(
          Bun.spawnSync(["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id"], {
            cwd: jjDir,
            stdout: "pipe",
          }).stdout,
        )
        .trim();

      // Dry-run leaves jj untouched
      const jjDry = await pullAllBranchesFromRelay({
        target: jjSetup.paperPath,
        relay: { hostToken },
        dryRun: true,
        configDir: jjCfg,
      });
      expect(jjDry.vcs).toBe("jj");
      expect(jjDry.wroteVcs).toBe(false);
      expect(jjDry.branches.map((b) => b.vcsBranch)).toEqual(["prozen/main", "prozen/alt-draft"]);

      // Real multi-branch jj pull creates both bookmarks and restores working copy to base commit
      const jjReal = await pullAllBranchesFromRelay({
        target: jjSetup.paperPath,
        relay: { hostToken },
        configDir: jjCfg,
      });
      expect(jjReal.vcs).toBe("jj");
      expect(jjReal.wroteVcs).toBe(true);
      expect(jjReal.branches.length).toBe(2);

      // Working copy returned cleanly to original base paper
      const jjAfterCommit = new TextDecoder()
        .decode(
          Bun.spawnSync(["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id"], {
            cwd: jjDir,
            stdout: "pipe",
          }).stdout,
        )
        .trim();
      expect(jjAfterCommit).toBe(jjBaseCommit);
      expect(readFileSync(jjSetup.paperPath, "utf8")).toContain("Original intro.");

      // Each jj bookmark holds its own distinct prose edits!
      const jjMainContent = new TextDecoder().decode(
        Bun.spawnSync(["jj", "--no-pager", "file", "show", "-r", "prozen/main", "paper.qmd"], {
          cwd: jjDir,
          stdout: "pipe",
        }).stdout,
      );
      const jjAltContent = new TextDecoder().decode(
        Bun.spawnSync(["jj", "--no-pager", "file", "show", "-r", "prozen/alt-draft", "paper.qmd"], {
          cwd: jjDir,
          stdout: "pipe",
        }).stdout,
      );
      expect(jjMainContent).toContain("Main branch revised intro.");
      expect(jjAltContent).toContain("Alternative draft bold intro.");
    }

    // --- Test B: Real `git`-only repository (creates `prozen/main` and `prozen/alt-draft` git branches) ---
    const gitDir = makeTempDir("prozen-pull-git-");
    const gitCfg = makeTempDir("prozen-pull-git-cfg-");
    expect(Bun.spawnSync(["git", "init", "-b", "main"], { cwd: gitDir }).exitCode).toBe(0);
    const gitSetup = await setupSessionInDir(gitDir, gitCfg);
    expect(Bun.spawnSync(["git", "add", "."], { cwd: gitDir }).exitCode).toBe(0);
    expect(
      Bun.spawnSync(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@uni.edu", "commit", "-m", "initial"],
        { cwd: gitDir },
      ).exitCode,
    ).toBe(0);

    // Dirty git working tree is rejected cleanly before creating any branches
    writeFileSync(join(gitDir, "untracked.txt"), "dirty\n");
    await expect(
      pullAllBranchesFromRelay({
        target: gitSetup.paperPath,
        relay: { hostToken },
        vcs: "git",
        configDir: gitCfg,
      }),
    ).rejects.toThrow(/uncommitted git changes/i);
    rmSync(join(gitDir, "untracked.txt"));

    // Clean git multi-branch pull creates both branches and checks back out to `main`
    const gitReal = await pullAllBranchesFromRelay({
      target: gitSetup.paperPath,
      relay: { hostToken },
      vcs: "git",
      configDir: gitCfg,
    });
    expect(gitReal.vcs).toBe("git");
    expect(gitReal.wroteVcs).toBe(true);
    expect(gitReal.branches.map((b) => b.vcsBranch)).toEqual(["prozen/main", "prozen/alt-draft"]);

    const curGitBranch = new TextDecoder()
      .decode(
        Bun.spawnSync(["git", "symbolic-ref", "--short", "HEAD"], {
          cwd: gitDir,
          stdout: "pipe",
        }).stdout,
      )
      .trim();
    expect(curGitBranch).toBe("main");
    expect(readFileSync(gitSetup.paperPath, "utf8")).toContain("Original intro.");

    const gitMainContent = new TextDecoder().decode(
      Bun.spawnSync(["git", "show", "prozen/main:paper.qmd"], {
        cwd: gitDir,
        stdout: "pipe",
      }).stdout,
    );
    const gitAltContent = new TextDecoder().decode(
      Bun.spawnSync(["git", "show", "prozen/alt-draft:paper.qmd"], {
        cwd: gitDir,
        stdout: "pipe",
      }).stdout,
    );
    expect(gitMainContent).toContain("Main branch revised intro.");
    expect(gitAltContent).toContain("Alternative draft bold intro.");

    // Single-branch `prozen pull --git` commits pulled edits cleanly on current git branch
    writeFileSync(join(gitDir, "staged.txt"), "staged\n");
    expect(Bun.spawnSync(["git", "add", "staged.txt"], { cwd: gitDir }).exitCode).toBe(0);
    await expect(
      pullFromRelay({
        target: gitSetup.paperPath,
        relay: { hostToken },
        createGitCommit: true,
        configDir: gitCfg,
      }),
    ).rejects.toThrow(/staged changes/i);
    expect(Bun.spawnSync(["git", "reset", "HEAD", "staged.txt"], { cwd: gitDir }).exitCode).toBe(0);
    rmSync(join(gitDir, "staged.txt"));

    const singleGitPull = await pullFromRelay({
      target: gitSetup.paperPath,
      relay: { hostToken },
      createGitCommit: true,
      configDir: gitCfg,
    });
    expect(singleGitPull.wroteFiles).toBe(true);
    expect(singleGitPull.gitCommitCreated).toBe(true);
    expect(readFileSync(gitSetup.paperPath, "utf8")).toContain("Main branch revised intro.");
    const lastCommitSubject = new TextDecoder()
      .decode(
        Bun.spawnSync(["git", "log", "-1", "--pretty=%s"], { cwd: gitDir, stdout: "pipe" }).stdout,
      )
      .trim();
    const lastCommitBody = new TextDecoder()
      .decode(
        Bun.spawnSync(["git", "log", "-1", "--pretty=%B"], { cwd: gitDir, stdout: "pipe" }).stdout,
      )
      .trim();
    expect(lastCommitSubject).toBe("Main edits");
    expect(lastCommitBody).toContain(`Prozen-Session: ${gitSetup.pub.sessionId}`);
  });

  test("multi-commit DAG-preserving replay for prozen pull in jj and git (shared fork point, folding, --all-revisions, --squash, incremental)", async () => {
    const hostToken = "host-secret-replay-dag-123456";
    const relay = new BunRelayServer({
      port: 0,
      auth: { hostSecret: hostToken, hostEmail: "host@uni.edu" },
      clientAssets: {
        clientJs: "/* js */",
        clientCss: "/* css */",
        katexCss: "/* katex */",
        getKatexFont: () => null,
      },
    });
    activeRelay = relay;

    // Seed a session with 3 named checkpoints across 2 branches + 1 intermediate auto checkpoint:
    //   rev0 (publish) -> cp1 ("Checkpoint 1: tighten intro", Alice)
    //                       ├─> auto1 (folded) -> cp2 ("Checkpoint 2: expand discussion", Alice) [main]
    //                       └─> branch(alt-draft) -> cp3 ("Alt draft: reviewer framing", Bob) [alt-draft]
    const seedMultiCheckpointSession = async (repoDir: string, cfgDir: string) => {
      const paperPath = join(repoDir, "paper.qmd");
      const htmlPath = join(repoDir, "paper.html");
      const baseQmd = [
        "---",
        "title: DAG Replay",
        "---",
        "",
        "Intro paragraph v0.",
        "",
        "Discussion paragraph v0.",
        "",
        "```{julia}",
        "1 + 1",
        "```",
        "",
      ].join("\n");
      writeFileSync(paperPath, baseQmd);
      writeFileSync(
        htmlPath,
        `<!DOCTYPE html><html><head></head><body><main><p>Intro paragraph v0.</p></main></body></html>`,
      );

      const pub = await publishToRelay({
        docPath: paperPath,
        relay: { relayUrl: relay.url, hostToken },
        reuseHtmlPath: htmlPath,
        configDir: cfgDir,
      });

      const store = relay.getSessionStore(pub.sessionId)!;
      const mainRt = store.getOrLoadBranchRuntime("main");

      // Checkpoint 1 on main (Alice)
      const textAfterCp1 = baseQmd.replace("Intro paragraph v0.", "Intro paragraph v1 tightened.");
      mainRt.doc.transact(() => {
        applyTextDiffToYText(getOrCreateFileText(mainRt.doc, "paper.qmd"), textAfterCp1);
      });
      const cp1 = store.createCheckpoint("main", {
        kind: "named",
        author: "alice@uni.edu",
        message: "Checkpoint 1: tighten intro",
      })!;

      // Intermediate auto checkpoint on main (folded into Checkpoint 2 in default replay mode)
      const textAfterAuto = textAfterCp1.replace("Discussion paragraph v0.", "Discussion draft WIP.");
      mainRt.doc.transact(() => {
        applyTextDiffToYText(getOrCreateFileText(mainRt.doc, "paper.qmd"), textAfterAuto);
      });
      store.createCheckpoint("main", { kind: "auto", author: "alice@uni.edu" });

      // Checkpoint 2 on main (Alice)
      const textAfterCp2 = textAfterAuto.replace(
        "Discussion draft WIP.",
        "Discussion paragraph v2 expanded.",
      );
      mainRt.doc.transact(() => {
        applyTextDiffToYText(getOrCreateFileText(mainRt.doc, "paper.qmd"), textAfterCp2);
      });
      store.createCheckpoint("main", {
        kind: "named",
        author: "alice@uni.edu",
        message: "Checkpoint 2: expand discussion",
      });

      // Fork `alt-draft` from Checkpoint 1 (NOT root!) and add Checkpoint 3 (Bob)
      const { branch: alt } = store.createBranch("alt-draft", cp1.id, "bob@uni.edu");
      const altRt = store.getOrLoadBranchRuntime(alt.id);
      const textAfterCp3 = textAfterCp1.replace(
        "Discussion paragraph v0.",
        "Discussion reframed for reviewers.",
      );
      altRt.doc.transact(() => {
        applyTextDiffToYText(getOrCreateFileText(altRt.doc, "paper.qmd"), textAfterCp3);
      });
      store.createCheckpoint(alt.id, {
        kind: "named",
        author: "bob@uni.edu",
        message: "Alt draft: reviewer framing",
      });

      return { paperPath, pub, store, textAfterCp2 };
    };

    // 1. Unit-check planReplaySteps modes against real exportForPull payload
    const unitDir = makeTempDir("prozen-replay-unit-");
    const unitCfg = makeTempDir("prozen-replay-unit-cfg-");
    const unitSetup = await seedMultiCheckpointSession(unitDir, unitCfg);
    const mainExport = unitSetup.store.exportForPull({ branchId: "main" });
    expect(mainExport.blobs).toBeDefined();
    expect(mainExport.revisionChain?.length).toBe(4); // publish, cp1, auto, cp2

    const defaultPlan = planReplaySteps(mainExport, { mode: "replay" });
    expect(defaultPlan.steps.map((s) => s.message)).toEqual([
      "Checkpoint 1: tighten intro",
      "Checkpoint 2: expand discussion",
    ]);

    const allRevPlan = planReplaySteps(mainExport, { mode: "all-revisions" });
    expect(allRevPlan.steps.length).toBe(3); // cp1, auto, cp2

    const squashPlan = planReplaySteps(mainExport, { mode: "squash" });
    expect(squashPlan.steps.length).toBe(1);
    expect(squashPlan.steps[0]!.message).toContain(`Prozen pull: ${unitSetup.pub.sessionId}`);

    // 2. Real `git` DAG-preserving multi-branch replay + incremental single-branch replay + --squash
    const gitDir = makeTempDir("prozen-replay-git-");
    const gitCfg = makeTempDir("prozen-replay-git-cfg-");
    expect(Bun.spawnSync(["git", "init", "-b", "main"], { cwd: gitDir }).exitCode).toBe(0);
    const gitSetup = await seedMultiCheckpointSession(gitDir, gitCfg);
    expect(Bun.spawnSync(["git", "add", "."], { cwd: gitDir }).exitCode).toBe(0);
    expect(
      Bun.spawnSync(
        ["git", "-c", "user.name=Host", "-c", "user.email=host@uni.edu", "commit", "-m", "base"],
        { cwd: gitDir },
      ).exitCode,
    ).toBe(0);

    const gitAll = await pullAllBranchesFromRelay({
      target: gitSetup.paperPath,
      relay: { hostToken },
      vcs: "git",
      configDir: gitCfg,
    });
    expect(gitAll.wroteVcs).toBe(true);
    expect(gitAll.branches.map((b) => [b.branchId, b.replayedCommits])).toEqual([
      ["main", 2],
      ["alt-draft", 1], // cp1 was already materialized by main and shared as the fork parent!
    ]);

    // Verify exact commit subjects and shared parent commit between prozen/main and prozen/alt-draft!
    const gitOut = (args: string[]) =>
      new TextDecoder()
        .decode(Bun.spawnSync(["git", ...args], { cwd: gitDir, stdout: "pipe" }).stdout)
        .trim();

    expect(gitOut(["log", "-2", "--pretty=%s", "prozen/main"]).split("\n")).toEqual([
      "Checkpoint 2: expand discussion",
      "Checkpoint 1: tighten intro",
    ]);
    expect(gitOut(["log", "-2", "--pretty=%s", "prozen/alt-draft"]).split("\n")).toEqual([
      "Alt draft: reviewer framing",
      "Checkpoint 1: tighten intro",
    ]);
    // Both branches share the EXACT same commit hash for Checkpoint 1!
    expect(gitOut(["rev-parse", "prozen/main~1"])).toBe(gitOut(["rev-parse", "prozen/alt-draft~1"]));
    // Author email metadata preserved!
    expect(gitOut(["log", "-1", "--pretty=%ae", "prozen/main"])).toBe("alice@uni.edu");
    expect(gitOut(["log", "-1", "--pretty=%ae", "prozen/alt-draft"])).toBe("bob@uni.edu");

    // Single-branch replay onto `main`: replays 2 commits, then incremental re-pull replays ONLY 1 new commit!
    const gitSingle1 = await pullFromRelay({
      target: gitSetup.paperPath,
      relay: { hostToken },
      createGitCommit: true,
      configDir: gitCfg,
    });
    expect(gitSingle1.replayedCommits).toBe(2);
    expect(gitOut(["log", "-2", "--pretty=%s", "HEAD"]).split("\n")).toEqual([
      "Checkpoint 2: expand discussion",
      "Checkpoint 1: tighten intro",
    ]);

    // Add Checkpoint 3 on remote main -> incremental pull replays ONLY Checkpoint 3 (no duplicates!)
    const mainRt = gitSetup.store.getOrLoadBranchRuntime("main");
    mainRt.doc.transact(() => {
      applyTextDiffToYText(
        getOrCreateFileText(mainRt.doc, "paper.qmd"),
        gitSetup.textAfterCp2.replace(
          "Discussion paragraph v2 expanded.",
          "Discussion paragraph v3 polished.",
        ),
      );
    });
    gitSetup.store.createCheckpoint("main", {
      kind: "named",
      author: "alice@uni.edu",
      message: "Checkpoint 3: final polish",
    });

    const gitSingle2 = await pullFromRelay({
      target: gitSetup.paperPath,
      relay: { hostToken },
      createGitCommit: true,
      configDir: gitCfg,
    });
    expect(gitSingle2.replayedCommits).toBe(1);
    expect(gitOut(["log", "-3", "--pretty=%s", "HEAD"]).split("\n")).toEqual([
      "Checkpoint 3: final polish",
      "Checkpoint 2: expand discussion",
      "Checkpoint 1: tighten intro",
    ]);

    // --squash flag creates a single legacy commit with "Prozen pull: ..."
    const squashDir = makeTempDir("prozen-replay-squash-");
    const squashCfg = makeTempDir("prozen-replay-squash-cfg-");
    expect(Bun.spawnSync(["git", "init", "-b", "main"], { cwd: squashDir }).exitCode).toBe(0);
    const squashSetup = await seedMultiCheckpointSession(squashDir, squashCfg);
    expect(Bun.spawnSync(["git", "add", "."], { cwd: squashDir }).exitCode).toBe(0);
    expect(
      Bun.spawnSync(
        ["git", "-c", "user.name=Host", "-c", "user.email=host@uni.edu", "commit", "-m", "base"],
        { cwd: squashDir },
      ).exitCode,
    ).toBe(0);
    const squashed = await pullFromRelay({
      target: squashSetup.paperPath,
      relay: { hostToken },
      createGitCommit: true,
      squash: true,
      configDir: squashCfg,
    });
    expect(squashed.replayedCommits).toBe(1);
    const squashSubject = new TextDecoder()
      .decode(
        Bun.spawnSync(["git", "log", "-1", "--pretty=%s"], { cwd: squashDir, stdout: "pipe" }).stdout,
      )
      .trim();
    expect(squashSubject).toContain(`Prozen pull: ${squashSetup.pub.sessionId}`);

    // 3. Real `jj` DAG-preserving multi-branch replay verifying exact descriptions & shared parent commit
    if (Bun.which("jj")) {
      const jjDir = makeTempDir("prozen-replay-jj-");
      const jjCfg = makeTempDir("prozen-replay-jj-cfg-");
      expect(Bun.spawnSync(["jj", "--no-pager", "git", "init"], { cwd: jjDir }).exitCode).toBe(0);
      const jjSetup = await seedMultiCheckpointSession(jjDir, jjCfg);
      expect(
        Bun.spawnSync(["jj", "--no-pager", "describe", "-m", "base paper"], { cwd: jjDir }).exitCode,
      ).toBe(0);

      const jjAll = await pullAllBranchesFromRelay({
        target: jjSetup.paperPath,
        relay: { hostToken },
        vcs: "jj",
        configDir: jjCfg,
      });
      expect(jjAll.vcs).toBe("jj");
      expect(jjAll.wroteVcs).toBe(true);
      expect(jjAll.branches.map((b) => [b.branchId, b.replayedCommits])).toEqual([
        ["main", 2],
        ["alt-draft", 1],
      ]);

      const jjOut = (args: string[]) =>
        new TextDecoder()
          .decode(Bun.spawnSync(["jj", "--no-pager", ...args], { cwd: jjDir, stdout: "pipe" }).stdout)
          .trim();

      const mainParentId = jjOut(["log", "-r", "prozen/main-", "--no-graph", "-T", "commit_id"]);
      const altParentId = jjOut(["log", "-r", "prozen/alt-draft-", "--no-graph", "-T", "commit_id"]);
      expect(mainParentId).toBe(altParentId);

      const mainTipDesc = jjOut(["log", "-r", "prozen/main", "--no-graph", "-T", "description.first_line()"]);
      const sharedDesc = jjOut(["log", "-r", "prozen/main-", "--no-graph", "-T", "description.first_line()"]);
      const altTipDesc = jjOut(["log", "-r", "prozen/alt-draft", "--no-graph", "-T", "description.first_line()"]);
      expect(mainTipDesc).toBe("Checkpoint 2: expand discussion");
      expect(sharedDesc).toBe("Checkpoint 1: tighten intro");
      expect(altTipDesc).toBe("Alt draft: reviewer framing");
    }
  });

  test("resetRelayData wipes sessions, assets, and published.json while keeping relay server & relay.json intact", async () => {
    const docDir = makeTempDir("prozen-reset-doc-");
    const cfgDir = makeTempDir("prozen-reset-cfg-");
    const hostToken = "reset-relay-test-host-secret-token";

    const relay = new BunRelayServer({
      port: 0,
      auth: { hostSecret: hostToken, hostEmail: "host@lab.org" },
      clientAssets: {
        clientJs: "",
        clientCss: "",
        katexCss: "",
        getKatexFont: () => null,
      },
    });
    activeRelay = relay;

    const { saveRelayConfig, readRelayConfig } = await import("../cli/src/relay-config.ts");
    saveRelayConfig(
      { relayUrl: relay.url, hostToken, hostEmail: "host@lab.org", provider: "self-hosted" },
      cfgDir,
    );

    const paper1 = join(docDir, "p1.qmd");
    const html1 = join(docDir, "p1.html");
    const paper2 = join(docDir, "p2.qmd");
    const html2 = join(docDir, "p2.html");
    writeFileSync(paper1, "# Paper 1\n\nBody 1.\n");
    writeFileSync(html1, "<html><body><p>Body 1.</p></body></html>");
    writeFileSync(paper2, "# Paper 2\n\nBody 2.\n");
    writeFileSync(html2, "<html><body><p>Body 2.</p></body></html>");

    const pub1 = await publishToRelay({ docPath: paper1, reuseHtmlPath: html1, configDir: cfgDir });
    const pub2 = await publishToRelay({ docPath: paper2, reuseHtmlPath: html2, configDir: cfgDir });

    // Dry run deletes nothing
    const dry = await resetRelayData({ yes: false, configDir: cfgDir });
    expect(dry.dryRun).toBe(true);
    expect(dry.targetSessions).toEqual([pub1.sessionId, pub2.sessionId].sort());
    expect((await listRelaySessions({ configDir: cfgDir })).sessions.length).toBe(2);

    // Single-session purge removes only pub1
    const single = await resetRelayData({ yes: true, session: pub1.sessionId, configDir: cfgDir });
    expect(single.dryRun).toBe(false);
    expect(single.scope).toBe("session");
    expect(single.purgedSessions).toBe(1);
    expect(single.purgedAssets).toBe(0);
    expect((await listRelaySessions({ configDir: cfgDir })).sessions.map((s) => s.sessionId)).toEqual([
      pub2.sessionId,
    ]);

    // Full reset purges remaining sessions AND assets, while keeping relay.json intact!
    const full = await resetRelayData({ yes: true, configDir: cfgDir });
    expect(full.dryRun).toBe(false);
    expect(full.scope).toBe("all");
    expect(full.purgedSessions).toBe(1);
    expect(full.purgedAssets).toBeGreaterThanOrEqual(2);
    expect((await listRelaySessions({ configDir: cfgDir })).sessions.length).toBe(0);
    expect(readRelayConfig(cfgDir)?.relayUrl).toBe(relay.url);
    expect(readRelayConfig(cfgDir)?.hostToken).toBe(hostToken);

    // Relay is immediately ready for a clean re-publish!
    const repub = await publishToRelay({ docPath: paper1, reuseHtmlPath: html1, configDir: cfgDir });
    expect(repub.mode).toBe("created");
  });

  test("parseBranchScopeSpec, parseCommentLevelSpec, and parseCollaboratorGrantSpec validate and parse rules cleanly", () => {
    expect(parseBranchScopeSpec("main")).toBe("main");
    expect(parseBranchScopeSpec("all")).toBe("all");
    expect(parseBranchScopeSpec("*")).toBe("all");
    expect(parseBranchScopeSpec("main,draft-1")).toEqual(["main", "draft-1"]);
    expect(parseBranchScopeSpec("main+draft-1+review")).toEqual(["main", "draft-1", "review"]);
    expect(() => parseBranchScopeSpec("   ")).toThrow(/Invalid branch scope/);

    expect(parseCommentLevelSpec("own")).toBe("own");
    expect(parseCommentLevelSpec("RESOLVE")).toBe("resolve");
    expect(parseCommentLevelSpec("moderate")).toBe("moderate");
    expect(parseCommentLevelSpec("none")).toBe("none");
    expect(() => parseCommentLevelSpec("admin")).toThrow(/Invalid comment privilege level/);

    expect(parseCollaboratorGrantSpec("Bob@uni.edu:all-branches,resolve")).toEqual({
      email: "bob@uni.edu",
      role: undefined,
      override: { branches: "all", commentLevel: "resolve" },
    });
    expect(
      parseCollaboratorGrantSpec("carol@uni.edu:commenter,branches=main+draft-2,no-history,comments=own"),
    ).toEqual({
      email: "carol@uni.edu",
      role: "commenter",
      override: { branches: ["main", "draft-2"], canViewHistory: false, commentLevel: "own" },
    });
    expect(parseCollaboratorGrantSpec("dave@uni.edu:viewer,history,main-only")).toEqual({
      email: "dave@uni.edu",
      role: "viewer",
      override: { canViewHistory: true, branches: "main" },
    });
    expect(() => parseCollaboratorGrantSpec("notanemail:history")).toThrow(/Invalid collaborator email/);
    expect(() => parseCollaboratorGrantSpec("bob@uni.edu:bogus-rule")).toThrow(/Unknown rule/);
  });

  test("publish access defaults, update preservation, and `prozen access` live inspect/update end-to-end", async () => {
    const dir = makeTempDir("prozen-cli-access-");
    const cfgDir = makeTempDir("prozen-cli-access-cfg-");
    const paperPath = join(dir, "paper.qmd");
    const htmlPath = join(dir, "paper.html");
    writeFileSync(paperPath, "# Paper\n\nInitial prose.\n", "utf-8");
    writeFileSync(htmlPath, "<html><body><p>Initial prose.</p></body></html>", "utf-8");

    const hostSecret = "host-secret-access-e2e-99999";
    const relay = new BunRelayServer({
      auth: {
        hostSecret,
        hostEmail: "host@lab.org",
        trustedProxyAuth: { emailHeader: "X-Auth-Email" },
      },
      clientAssets: {
        clientJs: "// js",
        clientCss: "/* css */",
        katexCss: "",
        getKatexFont: () => null,
      },
    });
    activeRelay = relay;

    // 1. Initial publish with distinct per-collaborator privileges
    const pub = await publishToRelay({
      docPath: paperPath,
      reuseHtmlPath: htmlPath,
      relay: { relayUrl: relay.url, hostToken: hostSecret },
      configDir: cfgDir,
      access: {
        hostEmail: "host@lab.org",
        editors: ["alice@uni.edu"],
        commenters: ["bob@uni.edu", "carol@uni.edu"],
        viewers: ["dave@uni.edu"],
        collaboratorPermissions: {
          "bob@uni.edu": { branches: "all", commentLevel: "resolve" },
          "carol@uni.edu": { canViewHistory: false, commentLevel: "own" },
        },
      },
    });

    // Create an extra branch `alt-draft` as Alice so we can verify live branch access enforcement
    const brRes = await fetch(`${relay.url}/s/${pub.sessionId}/__prozen/branches`, {
      method: "POST",
      headers: { "X-Auth-Email": "alice@uni.edu", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Alt Draft" }),
    });
    expect(brRes.status).toBe(201);

    // Verify enforcement right after publish:
    // - Bob (commenter + grant all-branches) CAN load alt-draft & see both branches in history
    expect(
      (await fetch(`${relay.url}/s/${pub.sessionId}?branch=alt-draft`, {
        headers: { "X-Auth-Email": "bob@uni.edu" },
      })).status,
    ).toBe(200);
    // - Carol (commenter + grant no-history, default main-only) CANNOT view history OR alt-draft
    expect(
      (await fetch(`${relay.url}/s/${pub.sessionId}/__prozen/history`, {
        headers: { "X-Auth-Email": "carol@uni.edu" },
      })).status,
    ).toBe(403);
    expect(
      (await fetch(`${relay.url}/s/${pub.sessionId}?branch=alt-draft`, {
        headers: { "X-Auth-Email": "carol@uni.edu" },
      })).status,
    ).toBe(403);
    // - Dave (viewer default) CANNOT view history OR alt-draft
    expect(
      (await fetch(`${relay.url}/s/${pub.sessionId}/__prozen/history`, {
        headers: { "X-Auth-Email": "dave@uni.edu" },
      })).status,
    ).toBe(403);

    // 2. `updateRelaySession` preserves existing editors/commenters/viewers & grants completely untouched!
    await updateRelaySession({
      target: paperPath,
      reuseHtmlPath: htmlPath,
      relay: { relayUrl: relay.url, hostToken: hostSecret },
      configDir: cfgDir,
    });

    const infoAfterUpdate = await getRelayAccess({
      target: paperPath,
      relay: { relayUrl: relay.url, hostToken: hostSecret },
      configDir: cfgDir,
    });
    expect(infoAfterUpdate.accessPolicy.editors).toEqual(["alice@uni.edu"]);
    expect(infoAfterUpdate.accessPolicy.commenters).toEqual(["bob@uni.edu", "carol@uni.edu"]);
    expect(infoAfterUpdate.accessPolicy.viewers).toEqual(["dave@uni.edu"]);
    expect(infoAfterUpdate.accessPolicy.viewerHistory).toBeUndefined();
    expect(infoAfterUpdate.accessPolicy.collaboratorPermissions?.["bob@uni.edu"]?.branches).toBe("all");

    // 2b. `prozen access` updates `viewerHistory: true` live without re-rendering and preserves all role lists & grants
    await updateRelayAccess({
      target: paperPath,
      relay: { relayUrl: relay.url, hostToken: hostSecret },
      configDir: cfgDir,
      viewerHistory: true,
    });
    const infoAfterViewerHistory = await getRelayAccess({
      target: paperPath,
      relay: { relayUrl: relay.url, hostToken: hostSecret },
      configDir: cfgDir,
    });
    expect(infoAfterViewerHistory.accessPolicy.editors).toEqual(["alice@uni.edu"]);
    expect(infoAfterViewerHistory.accessPolicy.commenters).toEqual(["bob@uni.edu", "carol@uni.edu"]);
    expect(infoAfterViewerHistory.accessPolicy.viewers).toEqual(["dave@uni.edu"]);
    expect(infoAfterViewerHistory.accessPolicy.viewerHistory).toBe(true);
    expect(infoAfterViewerHistory.accessPolicy.collaboratorPermissions?.["bob@uni.edu"]?.branches).toBe("all");
    expect(
      (await fetch(`${relay.url}/s/${pub.sessionId}/__prozen/history`, {
        headers: { "X-Auth-Email": "dave@uni.edu" },
      })).status,
    ).toBe(200);

    // 3. `updateRelayAccess` (`prozen access`) adds a new commenter, grants carol history + alt-draft, and resets bob's override
    const updated = await updateRelayAccess({
      target: paperPath,
      relay: { relayUrl: relay.url, hostToken: hostSecret },
      configDir: cfgDir,
      addCommenters: ["erin@uni.edu"],
      commenterCommentLevel: "resolve",
      viewerHistory: false,
      grants: [
        parseCollaboratorGrantSpec("carol@uni.edu:history,branches=main+alt-draft,moderate"),
      ],
      resetGrants: ["bob@uni.edu"],
    });

    expect(updated.accessPolicy.commenters).toContain("erin@uni.edu");
    expect(updated.accessPolicy.commenterCommentLevel).toBe("resolve");
    expect(updated.accessPolicy.viewerHistory).toBe(false);
    expect(updated.accessPolicy.collaboratorPermissions?.["bob@uni.edu"]).toBeUndefined();
    expect(updated.accessPolicy.collaboratorPermissions?.["carol@uni.edu"]).toEqual({
      canViewHistory: true,
      branches: ["main", "alt-draft"],
      commentLevel: "moderate",
    });

    // Live enforcement reflects every change immediately:
    // - Bob reverted to commenter default (`main`-only) -> alt-draft now 403!
    expect(
      (await fetch(`${relay.url}/s/${pub.sessionId}?branch=alt-draft`, {
        headers: { "X-Auth-Email": "bob@uni.edu" },
      })).status,
    ).toBe(403);
    // - Carol now has history + alt-draft -> 200!
    expect(
      (await fetch(`${relay.url}/s/${pub.sessionId}?branch=alt-draft`, {
        headers: { "X-Auth-Email": "carol@uni.edu" },
      })).status,
    ).toBe(200);
    expect(
      (await fetch(`${relay.url}/s/${pub.sessionId}/__prozen/history`, {
        headers: { "X-Auth-Email": "carol@uni.edu" },
      })).status,
    ).toBe(200);
    // - Dave back to no history -> 403!
    expect(
      (await fetch(`${relay.url}/s/${pub.sessionId}/__prozen/history`, {
        headers: { "X-Auth-Email": "dave@uni.edu" },
      })).status,
    ).toBe(403);

    const summaryText = formatAccessPolicySummary(updated);
    expect(summaryText).toContain(`Access policy for session "${pub.sessionId}"`);
    expect(summaryText).toContain("commenter: branches=main, history=yes, comments=resolve");
    expect(summaryText).toContain("viewer:    branches=main, history=no, comments=none");
    expect(summaryText).toContain("carol@uni.edu:");
    expect(summaryText).toContain("branches=main, alt-draft");
  });

  test("updateRelaySession prunes removed includes, surfaces merge conflicts, and supports --overwrite", async () => {
    const dir = makeTempDir("cli-relay-update-fix-");
    const cfgDir = makeTempDir("cli-relay-update-cfg-");
    const hostSecret = "update-fix-secret";
    const relay = new BunRelayServer({
      port: 0,
      auth: { hostSecret, hostEmail: "host@lab.org" },
      clientAssets: {
        clientJs: "/* js */",
        clientCss: "/* css */",
        katexCss: "/* katex */",
        getKatexFont: () => null,
      },
    });
    activeRelay = relay;

    const paperPath = join(dir, "paper.qmd");
    const summaryPath = join(dir, "summary.qmd");
    const appendixPath = join(dir, "appendix.qmd");
    const htmlPath = join(dir, "paper.html");

    const initialPaper = [
      "---",
      'title: "Short Paper"',
      "---",
      "",
      "{{< include summary.qmd >}}",
      "",
      "{{< include appendix.qmd >}}",
      "",
    ].join("\n");
    const brokenSummary = "## Summary\n\nAverts `{julia}averted_pct` of cases.\n";
    const fixedSummary = "## Summary\n\nAverts `{julia} averted_pct` of cases.\n";
    const appendixText = "## Appendix\n\nRemoved later.\n";

    writeFileSync(paperPath, initialPaper);
    writeFileSync(summaryPath, brokenSummary);
    writeFileSync(appendixPath, appendixText);
    writeFileSync(htmlPath, "<html><body><main><h1>Short Paper</h1></main></body></html>");

    // 1. Initial publish includes summary.qmd + appendix.qmd
    const pub1 = await publishToRelay({
      docPath: paperPath,
      relay: { relayUrl: relay.url, hostToken: hostSecret },
      access: { hostEmail: "host@lab.org", editors: ["alice@uni.edu"] },
      generateTokens: true,
      reuseHtmlPath: htmlPath,
      configDir: cfgDir,
    });
    const editToken = new URL(pub1.editUrl!).searchParams.get("token")!;

    // 2. Collaborator edits the same line in summary.qmd online
    const wsUrl = `${relay.url.replace("http://", "ws://")}/s/${pub1.sessionId}/__prozen/ws?branch=main`;
    const collab = await connectTokenWs(wsUrl, editToken);
    try {
      applyTextDiffToYText(
        getOrCreateFileText(collab.doc, "summary.qmd"),
        brokenSummary.replace("of cases.", "of local cases."),
      );
      await new Promise((r) => setTimeout(r, 80));
    } finally {
      collab.close();
    }

    // 3. Host removes appendix.qmd include AND fixes missing space in summary.qmd, then runs `prozen update`
    writeFileSync(
      paperPath,
      ["---", 'title: "Short Paper"', "---", "", "{{< include summary.qmd >}}", ""].join("\n"),
    );
    writeFileSync(summaryPath, fixedSummary);

    const pub2 = await updateRelaySession({
      target: paperPath,
      relay: { relayUrl: relay.url, hostToken: hostSecret },
      reuseHtmlPath: htmlPath,
      configDir: cfgDir,
    });

    expect(pub2.removedFiles).toEqual([{ branchId: "main", files: ["appendix.qmd"] }]);
    expect(pub2.conflicts).toEqual([
      { branchId: "main", file: "summary.qmd", conflictCount: 1 },
    ]);
    expect(pub2.staleFilesByBranch?.["main"]).toEqual(["summary.qmd"]);

    // `prozen pull --dry-run` succeeds cleanly WITHOUT `--allow-unsafe` (no orphaned appendix.qmd!)
    const dryPull = await pullFromRelay({
      target: paperPath,
      relay: { hostToken: hostSecret },
      dryRun: true,
      configDir: cfgDir,
    });
    expect(dryPull.changedFiles).toEqual(["summary.qmd"]);

    // 4. Host re-runs `prozen update --overwrite` to push local fixed `.qmd` files onto `main`
    const pub3 = await updateRelaySession({
      target: paperPath,
      relay: { relayUrl: relay.url, hostToken: hostSecret },
      overwriteProse: true,
      reuseHtmlPath: htmlPath,
      configDir: cfgDir,
    });

    expect(pub3.overwrittenBranches).toEqual(["main"]);
    expect(pub3.conflicts).toEqual([]);
    expect(pub3.staleFilesByBranch?.["main"]).toBeUndefined();

    // After `--overwrite`, remote `main` matches local files exactly (0 changed files on pull)
    const dryPullAfter = await pullFromRelay({
      target: paperPath,
      relay: { hostToken: hostSecret },
      dryRun: true,
      configDir: cfgDir,
    });
    expect(dryPullAfter.changedFiles).toEqual([]);
  });
});
