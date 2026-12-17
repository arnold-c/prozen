import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type PreviewManifest,
  type RelayHistoryPayload,
  type RelayRevisionDetail,
  type ServerToClientMessage,
  MANIFEST_VERSION,
} from "@prozen/shared";
import { ProzenServer } from "../cli/src/server.ts";
import { detectLocalVcs } from "../cli/src/vcs-history.ts";

const tempDirs: string[] = [];
const activeServers: ProzenServer[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeManifest(docDir: string, rootFile = "paper.qmd"): PreviewManifest {
  return {
    version: MANIFEST_VERSION,
    rootFile,
    projectDir: docDir,
    docDir,
    renderedAt: "2026-12-16T00:00:00Z",
    watchedFiles: [join(docDir, rootFile)],
    regions: {
      [rootFile]: [
        { regionId: `${rootFile}#0`, chunkIndex: 0, startLine: 1, endLine: 20, sectionIds: [] },
      ],
    },
    cells: {},
    inlines: {},
    xrefs: {},
    citations: {},
  };
}

function makeAssets() {
  return {
    clientJs: "/* js */",
    clientCss: "/* css */",
    katexCss: "/* katex */",
    getKatexFont: () => null,
  };
}

function runCmd(cmd: string[], cwd: string): string {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(
      `Command failed (${cmd.join(" ")}): ${new TextDecoder().decode(proc.stderr)}`,
    );
  }
  return new TextDecoder().decode(proc.stdout).trim();
}

async function connectAndGetConnected(port: number): Promise<Extract<ServerToClientMessage, { type: "connected" }>> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/__prozen/ws`);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("Timed out waiting for connected message"));
    }, 3000);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "hello", role: "browser", crdt: true }));
    });
    ws.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      const msg = JSON.parse(ev.data) as ServerToClientMessage;
      if (msg.type === "connected") {
        clearTimeout(timer);
        ws.close();
        resolve(msg);
      }
    });
    ws.addEventListener("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

afterEach(() => {
  while (activeServers.length > 0) {
    activeServers.pop()!.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

describe("Local VCS History Backend (cli/src/vcs-history.ts + ProzenServer)", () => {
  test("non-repo directory disables local VCS history cleanly", async () => {
    const dir = makeTempDir("prozen-novcs-");
    const paperPath = join(dir, "paper.qmd");
    writeFileSync(paperPath, "# Paper\n\nPlain prose.\n");

    expect(detectLocalVcs(dir)).toBeNull();

    const server = new ProzenServer({
      port: 0,
      htmlContent: "<html><body><main><p>Plain prose.</p></main></body></html>",
      manifest: makeManifest(dir),
      watchedFiles: [paperPath],
      watchedQmdFiles: [paperPath],
      watchedBibFiles: [],
      assets: makeAssets(),
      enableWatcher: false,
      onResync: async () => {
        throw new Error("unused");
      },
    });
    activeServers.push(server);

    expect(server.localVcs).toBeNull();
    const histRes = await fetch(`${server.url}/__prozen/history`);
    expect(histRes.status).toBe(404);

    const connected = await connectAndGetConnected(server.port);
    expect(connected.capabilities).toBeUndefined();
  });

  test("git-backed ProzenServer supports history, @working diff, scoped checkpoints, non-destructive rollback, branching, and resync on code diff", async () => {
    const dir = makeTempDir("prozen-local-git-");
    runCmd(["git", "init", "-b", "main"], dir);
    runCmd(["git", "config", "user.name", "Local Author"], dir);
    runCmd(["git", "config", "user.email", "author@local.test"], dir);

    const paperPath = join(dir, "paper.qmd");
    const unrelatedPath = join(dir, "notes.txt");
    const baseQmd = "# Title\n\nInitial prose.\n\n```{python}\nx = 1\n```\n";
    writeFileSync(paperPath, baseQmd);
    writeFileSync(unrelatedPath, "unrelated v1\n");
    runCmd(["git", "add", "."], dir);
    runCmd(["git", "commit", "-m", "Initial manuscript"], dir);
    const rev0 = runCmd(["git", "rev-parse", "HEAD"], dir).slice(0, 12);

    let resyncCount = 0;
    const server = new ProzenServer({
      port: 0,
      htmlContent: "<html><body><main><p>Initial prose.</p></main></body></html>",
      manifest: makeManifest(dir),
      watchedFiles: [paperPath],
      watchedQmdFiles: [paperPath],
      watchedBibFiles: [],
      assets: makeAssets(),
      enableWatcher: false,
      onResync: async () => {
        resyncCount++;
        return {
          htmlContent: "<html><body><main><p>Resynced.</p></main></body></html>",
          manifest: makeManifest(dir),
          watchedFiles: [paperPath],
          watchedQmdFiles: [paperPath],
          watchedBibFiles: [],
        };
      },
    });
    activeServers.push(server);

    expect(server.localVcs).toBe("git");

    // 1. WebSocket connected handshake advertises VCS capabilities & active branch
    const connected = await connectAndGetConnected(server.port);
    expect(connected.mode).toBe("local");
    expect(connected.branchId).toBe("main");
    expect(connected.capabilities?.canViewHistory).toBe(true);
    expect(connected.capabilities?.canCheckpoint).toBe(true);
    expect(connected.capabilities?.canRollback).toBe(true);
    expect(connected.capabilities?.canBranch).toBe(true);
    expect(connected.branches?.map((b) => b.id)).toEqual(["main"]);

    // 2. Edit paper.qmd in CRDT (and stage an UNRELATED user file `notes.txt`!)
    const editedQmd = baseQmd.replace("Initial prose.", "Refined prose v2.");
    server.crdtStore.applyExternalContent("paper.qmd", editedQmd, "editor");
    writeFileSync(paperPath, editedQmd);
    writeFileSync(unrelatedPath, "unrelated staged v2\n");
    runCmd(["git", "add", "notes.txt"], dir);

    // History surfaces live uncommitted workingCopy for main
    const histBefore = (await (await fetch(`${server.url}/__prozen/history`)).json()) as RelayHistoryPayload;
    expect(histBefore.workingCopy?.main?.changedFiles).toEqual(["paper.qmd"]);
    expect(histBefore.workingCopy?.main?.stats.linesAdded).toBe(1);

    // `@working` revision detail returns unified diff
    const wcDetail = (await (
      await fetch(`${server.url}/__prozen/revisions/${encodeURIComponent("@working")}`)
    ).json()) as RelayRevisionDetail;
    expect(wcDetail.revision.id).toBe("@working");
    expect(wcDetail.diffs[0]?.unifiedDiff).toContain("+Refined prose v2.");

    // 3. Save checkpoint -> commits ONLY paper.qmd, leaving user's staged `notes.txt` untouched!
    const cpRes = await fetch(`${server.url}/__prozen/checkpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Tighten intro prose" }),
    });
    expect(cpRes.status).toBe(200);
    const cpJson = (await cpRes.json()) as {
      ok: boolean;
      revision: { id: string; message: string };
    };
    expect(cpJson.revision.message).toBe("Tighten intro prose");
    const rev1 = cpJson.revision.id;

    // Safety check: ONLY paper.qmd was committed; `notes.txt` is STILL staged in user's index!
    expect(runCmd(["git", "show", "--name-only", "--pretty=", "HEAD"], dir)).toBe("paper.qmd");
    expect(runCmd(["git", "diff", "--cached", "--name-only"], dir)).toBe("notes.txt");
    expect(readFileSync(unrelatedPath, "utf8")).toBe("unrelated staged v2\n");

    // Revision detail for rev1 shows the exact diff
    const rev1Detail = (await (
      await fetch(`${server.url}/__prozen/revisions/${encodeURIComponent(rev1)}`)
    ).json()) as RelayRevisionDetail;
    expect(rev1Detail.revision.id).toBe(rev1);
    expect(rev1Detail.diffs[0]?.unifiedDiff).toContain("+Refined prose v2.");

    // 4. Non-destructive rollback to rev0 restores ONLY paper.qmd and updates CrdtDocumentStore immediately!
    const rbRes = await fetch(`${server.url}/__prozen/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetRevId: rev0, message: "Restore original intro" }),
    });
    expect(rbRes.status).toBe(200);
    expect(readFileSync(paperPath, "utf8")).toContain("Initial prose.");
    expect(server.crdtStore.getFileContent("paper.qmd")).toContain("Initial prose.");
    // Unrelated user file was NOT clobbered by rollback!
    expect(readFileSync(unrelatedPath, "utf8")).toBe("unrelated staged v2\n");

    // 5. Branch creation fails safely while unrelated `notes.txt` is dirty when switching to an earlier base
    const blockedBrRes = await fetch(`${server.url}/__prozen/branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "alt-draft", fromRevId: rev1 }),
    });
    expect(blockedBrRes.status).toBe(400);

    // Commit unrelated file cleanly, then branch from rev1!
    runCmd(["git", "commit", "-m", "user notes"], dir);

    const brRes = await fetch(`${server.url}/__prozen/branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "alt-draft", fromRevId: rev1 }),
    });
    expect(brRes.status).toBe(201);
    const brJson = (await brRes.json()) as { ok: boolean; branch: { id: string }; branchId: string };
    expect(brJson.branch.id).toBe("alt-draft");
    expect(server.crdtStore.getFileContent("paper.qmd")).toContain("Refined prose v2.");

    // Modify code cell on `alt-draft` and checkpoint it, then switch back to `main` -> triggers Pass-1 resync!
    const codeChanged = editedQmd.replace("x = 1", "x = 999");
    writeFileSync(paperPath, codeChanged);
    server.crdtStore.applyExternalContent("paper.qmd", codeChanged, "editor");
    expect(
      (
        await fetch(`${server.url}/__prozen/checkpoints`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message: "Change code on alt-draft" }),
        })
      ).status,
    ).toBe(200);

    const swRes = await fetch(`${server.url}/__prozen/switch-branch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branchId: "main" }),
    });
    expect(swRes.status).toBe(200);
    const swJson = (await swRes.json()) as { ok: boolean; branchId: string; resyncTriggered: boolean };
    expect(swJson.branchId).toBe("main");
    expect(swJson.resyncTriggered).toBe(true);
    expect(resyncCount).toBeGreaterThanOrEqual(1);
    expect(server.crdtStore.getFileContent("paper.qmd")).toContain("Initial prose.");
  });

  test("jj-backed ProzenServer supports history, @working diff, checkpoint (describe+new), scoped rollback, and bookmark branching", async () => {
    if (!Bun.which("jj")) return;

    const dir = makeTempDir("prozen-local-jj-");
    runCmd(["jj", "--no-pager", "git", "init"], dir);

    const paperPath = join(dir, "paper.qmd");
    const scratchPath = join(dir, "scratch.txt");
    const baseQmd = "# JJ Study\n\nOriginal paragraph.\n\n```{julia}\n1 + 1\n```\n";
    writeFileSync(paperPath, baseQmd);
    writeFileSync(scratchPath, "scratch v1\n");
    runCmd(["jj", "--no-pager", "describe", "-m", "Base manuscript"], dir);
    runCmd(["jj", "--no-pager", "bookmark", "create", "main", "-r", "@"], dir);
    const rev0 = runCmd(["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id"], dir).slice(0, 12);
    runCmd(["jj", "--no-pager", "new"], dir);

    const server = new ProzenServer({
      port: 0,
      htmlContent: "<html><body><main><p>Original paragraph.</p></main></body></html>",
      manifest: makeManifest(dir),
      watchedFiles: [paperPath],
      watchedQmdFiles: [paperPath],
      watchedBibFiles: [],
      assets: makeAssets(),
      enableWatcher: false,
      onResync: async () => ({
        htmlContent: "<html><body><main><p>Resynced.</p></main></body></html>",
        manifest: makeManifest(dir),
        watchedFiles: [paperPath],
        watchedQmdFiles: [paperPath],
        watchedBibFiles: [],
      }),
    });
    activeServers.push(server);

    expect(server.localVcs).toBe("jj");

    // 1. Live edit appears immediately in `workingCopy` and `@working`
    const editedQmd = baseQmd.replace("Original paragraph.", "JJ edited paragraph.");
    writeFileSync(paperPath, editedQmd);
    writeFileSync(scratchPath, "scratch v2\n");
    server.crdtStore.applyExternalContent("paper.qmd", editedQmd, "editor");

    const hist1 = (await (await fetch(`${server.url}/__prozen/history`)).json()) as RelayHistoryPayload;
    expect(hist1.branches.map((b) => b.id)).toContain("main");
    expect(hist1.workingCopy?.main?.changedFiles).toEqual(["paper.qmd"]);

    const wcDetail = (await (
      await fetch(`${server.url}/__prozen/revisions/${encodeURIComponent("@working")}`)
    ).json()) as RelayRevisionDetail;
    expect(wcDetail.diffs[0]?.unifiedDiff).toContain("+JJ edited paragraph.");

    // 2. Save checkpoint -> runs `jj describe` + advances `main` + `jj new` (leaving clean @!)
    const cpRes = await fetch(`${server.url}/__prozen/checkpoints`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Polish intro in jj" }),
    });
    expect(cpRes.status).toBe(200);
    const cpJson = (await cpRes.json()) as { ok: boolean; revision: { id: string; message: string } };
    expect(cpJson.revision.message).toBe("Polish intro in jj");
    const rev1 = cpJson.revision.id;

    // Current working copy `@` is now empty & clean on top of the described checkpoint!
    expect(runCmd(["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "description"], dir)).toBe("");
    expect(
      runCmd(["jj", "--no-pager", "log", "-r", "main", "--no-graph", "-T", "description.first_line()"], dir),
    ).toBe("Polish intro in jj");

    // 3. Rollback to rev0 restores ONLY paper.qmd (leaving scratch.txt at v2!)
    const rbRes = await fetch(`${server.url}/__prozen/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetRevId: rev0 }),
    });
    expect(rbRes.status).toBe(200);
    expect(readFileSync(paperPath, "utf8")).toContain("Original paragraph.");
    expect(server.crdtStore.getFileContent("paper.qmd")).toContain("Original paragraph.");
    expect(readFileSync(scratchPath, "utf8")).toBe("scratch v2\n");

    // 4. Create branch `alt-jj` from rev1 -> switches working copy to alt-jj with rev1's prose!
    const brRes = await fetch(`${server.url}/__prozen/branches`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "alt-jj", fromRevId: rev1 }),
    });
    expect(brRes.status).toBe(201);
    expect(server.crdtStore.getFileContent("paper.qmd")).toContain("JJ edited paragraph.");

    // 5. Switch back to `main` -> restores main's current HEAD prose in CrdtDocumentStore!
    const swRes = await fetch(`${server.url}/__prozen/switch-branch`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ branchId: "main" }),
    });
    expect(swRes.status).toBe(200);
    expect(server.crdtStore.getFileContent("paper.qmd")).toContain("Original paragraph.");
  });
});
