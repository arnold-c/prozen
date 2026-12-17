import { afterEach, describe, expect, test } from "bun:test";
import {
  type PreviewManifest,
  type RelayHistoryPayload,
  type ServerToClientMessage,
  MANIFEST_VERSION,
  Y,
  addAnchoredComment,
  applyTextDiffToYText,
  awarenessProtocol,
  CRDT_MSG_SYNC,
  decoding,
  encodeAwarenessUpdateFrame,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encoding,
  getFilesMap,
  getOrCreateFileText,
  listAnchoredComments,
  syncProtocol,
} from "@prozen/shared";
import { clearJwksCache } from "../relay/src/auth.ts";
import { BunRelayServer } from "../relay/src/bun-server.ts";
import { BunSqliteStorage } from "../relay/src/bun-storage.ts";
import type { CfR2Bucket } from "../relay/src/cf-types.ts";
import { CfR2AssetStore } from "../relay/src/durable-object.ts";
import { RelaySessionController } from "../relay/src/session-controller.ts";
import { RelaySessionStore } from "../relay/src/session-store.ts";
import { MemoryAssetStore } from "../relay/src/storage.ts";

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function generateTestRsaKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pubJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    privateKey: pair.privateKey,
    jwk: { kid, kty: pubJwk.kty!, alg: "RS256", use: "sig", n: pubJwk.n!, e: pubJwk.e! },
  };
}

async function signAccessJwt(privateKey: CryptoKey, kid: string, email: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const h = toBase64Url(enc.encode(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })));
  const p = toBase64Url(
    enc.encode(
      JSON.stringify({
        iss: "https://labteam.cloudflareaccess.com",
        aud: ["aud-prozen-e2e"],
        email,
        exp: now + 3600,
      }),
    ),
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, enc.encode(`${h}.${p}`)),
  );
  return `${h}.${p}.${toBase64Url(sig)}`;
}

async function connectRelayWsClient(
  url: string,
  headers: Record<string, string>,
): Promise<{
  ws: WebSocket;
  doc: Y.Doc;
  connected: Extract<ServerToClientMessage, { type: "connected" }>;
  jsonMessages: ServerToClientMessage[];
  waitForJson: (pred: (m: ServerToClientMessage) => boolean, timeoutMs?: number) => Promise<ServerToClientMessage>;
  waitForText: (file: string, substr: string, timeoutMs?: number) => Promise<string>;
  close: () => void;
}> {
  const doc = new Y.Doc();
  const REMOTE = Symbol("remote");
  const jsonMessages: ServerToClientMessage[] = [];
  const waiters: Array<{
    pred: (m: ServerToClientMessage) => boolean;
    resolve: (m: ServerToClientMessage) => void;
  }> = [];

  const ws = new WebSocket(url, { headers } as unknown as string[]);
  ws.binaryType = "arraybuffer";

  doc.on("update", (u, origin) => {
    if (origin === REMOTE) return;
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(encodeSyncUpdateFrame(u));
    }
  });

  let connectedMsg!: Extract<ServerToClientMessage, { type: "connected" }>;
  let synced = false;
  let resolveReady!: () => void;
  const readyPromise = new Promise<void>((r) => {
    resolveReady = r;
  });

  ws.addEventListener("open", () => {
    ws.send(JSON.stringify({ type: "hello", role: "browser", crdt: true }));
  });

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") {
      const msg = JSON.parse(ev.data) as ServerToClientMessage;
      jsonMessages.push(msg);
      if (msg.type === "connected") {
        connectedMsg = msg;
        ws.send(encodeSyncStep1Frame(doc));
      }
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i]!.pred(msg)) {
          const w = waiters.splice(i, 1)[0]!;
          w.resolve(msg);
        }
      }
      return;
    }

    const bytes = new Uint8Array(ev.data as ArrayBuffer);
    const dec = decoding.createDecoder(bytes);
    const msgType = decoding.readVarUint(dec);
    if (msgType === CRDT_MSG_SYNC) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, CRDT_MSG_SYNC);
      const subType = syncProtocol.readSyncMessage(dec, enc, doc, REMOTE);
      if (encoding.length(enc) > 1) {
        ws.send(encoding.toUint8Array(enc));
      }
      if (subType === syncProtocol.messageYjsSyncStep2 && !synced) {
        synced = true;
        resolveReady();
      }
    }
  });

  await Promise.race([
    readyPromise,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error("WS sync timeout")), 3000)),
  ]);

  return {
    ws,
    doc,
    connected: connectedMsg,
    jsonMessages,
    waitForJson: (pred, timeoutMs = 2500) => {
      const existing = jsonMessages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timeout waiting for JSON message")), timeoutMs);
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    },
    waitForText: (file, substr, timeoutMs = 2500) => {
      const check = () => getFilesMap(doc).get(file)?.toString() ?? "";
      if (check().includes(substr)) return Promise.resolve(check());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout waiting for '${substr}'`)), timeoutMs);
        const onUpdate = () => {
          const cur = check();
          if (cur.includes(substr)) {
            clearTimeout(timer);
            doc.off("update", onUpdate);
            resolve(cur);
          }
        };
        doc.on("update", onUpdate);
      });
    },
    close: () => {
      ws.close();
      doc.destroy();
    },
  };
}

let activeRelay: BunRelayServer | null = null;

afterEach(() => {
  activeRelay?.close();
  activeRelay = null;
});

describe("Slice 4: Relay HTTP + WebSocket + SSE + Cloudflare Access E2E", () => {
  test("multi-user live editing, commenter role, history/rollback/branching, and prose-preserving host Pass-1 refresh", async () => {
    clearJwksCache();
    const key = await generateTestRsaKey("e2e-kid");
    const hostSecret = "host-secret-token-for-e2e-tests";

    const relay = new BunRelayServer({
      port: 0,
      auth: {
        hostSecret,
        hostEmail: "owner@lab.org",
        cfAccess: {
          teamDomain: "labteam.cloudflareaccess.com",
          aud: "aud-prozen-e2e",
        },
        fetchJwks: async () => ({ keys: [key.jwk] }),
      },
      clientAssets: {
        clientJs: "/* client.js */",
        clientCss: "/* client.css */",
        katexCss: "/* katex.css */",
        getKatexFont: () => null,
      },
    });
    activeRelay = relay;

    const aliceJwt = await signAccessJwt(key.privateKey, "e2e-kid", "alice@uni.edu");
    const bobJwt = await signAccessJwt(key.privateKey, "e2e-kid", "bob@uni.edu");
    const reviewerJwt = await signAccessJwt(key.privateKey, "e2e-kid", "reviewer@uni.edu");
    const readerJwt = await signAccessJwt(key.privateKey, "e2e-kid", "reader@uni.edu");
    const hostHeaders = {
      Authorization: `Bearer ${hostSecret}`,
      "Content-Type": "application/json",
    };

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

    const baseQmd = "# Title\n\nInitial prose.\n\n```{julia}\nplot_a()\n```\n";

    // 1. Host uploads an allowlisted figure asset & publishes session `paper-demo`
    const figBytes = new TextEncoder().encode("<svg>PLOT_V1</svg>");
    const figHashBuf = await crypto.subtle.digest("SHA-256", figBytes);
    const figSha = Array.from(new Uint8Array(figHashBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    const putAssetRes = await fetch(`${relay.url}/admin/assets/${figSha}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${hostSecret}`, "Content-Type": "image/svg+xml" },
      body: figBytes,
    });
    expect(putAssetRes.status).toBe(201);

    const pubRes = await fetch(`${relay.url}/admin/sessions/paper-demo/publish`, {
      method: "POST",
      headers: hostHeaders,
      body: JSON.stringify({
        sessionId: "paper-demo",
        rootFile: "paper.qmd",
        html: '<html><head></head><body><img src="figs/plot.svg" /><p>Hello</p></body></html>',
        assets: { "figs/plot.svg": { sha256: figSha, contentType: "image/svg+xml" } },
        manifest,
        files: { "paper.qmd": baseQmd },
        accessPolicy: {
          hostEmail: "owner@lab.org",
          editors: ["alice@uni.edu", "bob@uni.edu"],
          commenters: ["reviewer@uni.edu"],
          viewers: ["reader@uni.edu"],
        },
      }),
    });
    expect(pubRes.status).toBe(201);
    const pubJson = (await pubRes.json()) as { revision: { id: string } };
    const rev0 = pubJson.revision.id;

    // 2. Collaborator CANNOT hit `/admin/*`, CANNOT read unallowlisted assets, CAN load injected HTML
    const evilAdmin = await fetch(`${relay.url}/admin/sessions/paper-demo/pull`, {
      headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
    });
    expect(evilAdmin.status).toBe(403);

    const htmlRes = await fetch(`${relay.url}/s/paper-demo`, {
      headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
    });
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain('content="/s/paper-demo"');
    expect(html).toContain('src="/s/paper-demo/assets/figs/plot.svg"');
    expect(html).toMatch(/\/s\/paper-demo\/__prozen\/client\.css\?v=[a-f0-9]+/);
    expect(html).toMatch(/\/s\/paper-demo\/__prozen\/client\.js\?v=[a-f0-9]+/);

    const figRes = await fetch(`${relay.url}/s/paper-demo/assets/figs/plot.svg`, {
      headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
    });
    expect(figRes.status).toBe(200);
    expect(figRes.headers.get("cache-control")).toBe("private, no-cache");
    expect(figRes.headers.get("etag")).toBe(`"${figSha}"`);
    expect(figRes.headers.get("vary")).toContain("Cf-Access-Jwt-Assertion");
    expect(await figRes.text()).toBe("<svg>PLOT_V1</svg>");

    // Conditional revalidation returns 304 Not Modified without re-downloading
    const fig304 = await fetch(`${relay.url}/s/paper-demo/assets/figs/plot.svg`, {
      headers: {
        "Cf-Access-Jwt-Assertion": aliceJwt,
        "If-None-Match": `"${figSha}"`,
      },
    });
    expect(fig304.status).toBe(304);
    expect(fig304.headers.get("cache-control")).toBe("private, no-cache");

    const secretRes = await fetch(`${relay.url}/s/paper-demo/assets/../.env`, {
      headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
    });
    expect(secretRes.status).toBe(404);

    // 3. Alice (editor), Bob (editor), and Reviewer (commenter) connect over WebSocket
    const wsUrl = relay.url.replace("http://", "ws://") + "/s/paper-demo/__prozen/ws?branch=main";
    const aliceClient = await connectRelayWsClient(wsUrl, { "Cf-Access-Jwt-Assertion": aliceJwt });
    const bobClient = await connectRelayWsClient(wsUrl, { "Cf-Access-Jwt-Assertion": bobJwt });
    const revClient = await connectRelayWsClient(wsUrl, { "Cf-Access-Jwt-Assertion": reviewerJwt });

    try {
      // Verify capabilities: collaborators NEVER get Full Render or Re-sync!
      expect(aliceClient.connected.mode).toBe("relay");
      expect(aliceClient.connected.role).toBe("editor");
      expect(aliceClient.connected.capabilities?.canEdit).toBe(true);
      expect(aliceClient.connected.capabilities?.canFullRender).toBe(false);
      expect(aliceClient.connected.capabilities?.canResync).toBe(false);
      expect(revClient.connected.role).toBe("commenter");
      expect(revClient.connected.capabilities?.canEdit).toBe(false);
      expect(revClient.connected.capabilities?.canComment).toBe(true);

      // Collaborator attempting render_request over WS gets explicit render_error!
      aliceClient.ws.send(JSON.stringify({ type: "render_request" }));
      const renderErr = await aliceClient.waitForJson((m) => m.type === "render_error");
      expect(renderErr.type).toBe("render_error");

      // Alice edits prose -> syncs live to Bob!
      applyTextDiffToYText(
        getOrCreateFileText(aliceClient.doc, "paper.qmd"),
        baseQmd.replace("Initial prose.", "Alice live prose edit."),
      );
      expect(await bobClient.waitForText("paper.qmd", "Alice live prose edit.")).toContain(
        "Alice live prose edit.",
      );

      // Before saving a checkpoint, `/__prozen/history` surfaces live `workingCopy` and `/__prozen/revisions/@working` serves its diff
      const liveHistRes = await fetch(`${relay.url}/s/paper-demo/__prozen/history`, {
        headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
      });
      expect(liveHistRes.status).toBe(200);
      const liveHist = (await liveHistRes.json()) as RelayHistoryPayload;
      expect(liveHist.workingCopy?.main?.changedFiles).toEqual(["paper.qmd"]);
      expect(liveHist.workingCopy?.main?.authors).toContain("alice@uni.edu");

      const wcDetailRes = await fetch(
        `${relay.url}/s/paper-demo/__prozen/revisions/${encodeURIComponent("@working")}?branch=main`,
        { headers: { "Cf-Access-Jwt-Assertion": aliceJwt } },
      );
      expect(wcDetailRes.status).toBe(200);
      const wcDetail = (await wcDetailRes.json()) as {
        revision: { id: string; kind: string };
        diffs: Array<{ file: string; unifiedDiff: string }>;
      };
      expect(wcDetail.revision.id).toBe("@working");
      expect(wcDetail.revision.kind).toBe("working");
      expect(wcDetail.diffs[0]?.unifiedDiff).toContain("+Alice live prose edit.");

      // Alice attempts to tamper with `{julia}` code cell -> rejected with prose_rejected!
      applyTextDiffToYText(
        getOrCreateFileText(aliceClient.doc, "paper.qmd"),
        baseQmd.replace("plot_a()", "evil_exec()"),
      );
      const rejMsg = await aliceClient.waitForJson((m) => m.type === "prose_rejected");
      expect(rejMsg.type).toBe("prose_rejected");

      // Reviewer adds an anchored comment -> syncs live to Alice & Bob!
      addAnchoredComment(revClient.doc, {
        file: "paper.qmd",
        startOffset: 0,
        endOffset: 7,
        exactQuote: "# Title",
        body: "Could we make the title more specific?",
        author: { name: "Reviewer", color: "#059669", email: "reviewer@uni.edu" },
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(listAnchoredComments(aliceClient.doc).length).toBe(1);

      // Alice saves a named checkpoint via HTTP (verified email ALWAYS wins over any spoofed X-Prozen-User-Name)
      const cpRes = await fetch(`${relay.url}/s/paper-demo/__prozen/checkpoints`, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": aliceJwt,
          "Content-Type": "application/json",
          "X-Prozen-User-Name": "SpoofedName",
        },
        body: JSON.stringify({ branchId: "main", message: "Alice checkpoint" }),
      });
      expect(cpRes.status).toBe(200);
      const cpJson = (await cpRes.json()) as { revision: { id: string; authors: string[] } };
      expect(cpJson.revision.authors).toContain("alice@uni.edu");
      expect(cpJson.revision.authors).not.toContain("SpoofedName");
      const cpRevId = cpJson.revision.id;

      // Reviewer cannot create branches (403)
      const revBranchRes = await fetch(`${relay.url}/s/paper-demo/__prozen/branches`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": reviewerJwt, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "nope", fromRevId: rev0 }),
      });
      expect(revBranchRes.status).toBe(403);

      // Reviewer CAN set a cosmetic display-name label via `/__prozen/profile` without touching access control
      const profRes = await fetch(`${relay.url}/s/paper-demo/__prozen/profile`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": reviewerJwt, "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: "Dr. Reviewer" }),
      });
      expect(profRes.status).toBe(200);
      const profJson = (await profRes.json()) as {
        ok: boolean;
        email: string;
        displayName: string;
        displayNames: Record<string, string>;
      };
      expect(profJson.email).toBe("reviewer@uni.edu");
      expect(profJson.displayName).toBe("Dr. Reviewer");
      expect(profJson.displayNames["reviewer@uni.edu"]).toBe("Dr. Reviewer");

      // Bob branches off initial rev0!
      const branchRes = await fetch(`${relay.url}/s/paper-demo/__prozen/branches`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": bobJwt, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Alt Draft", fromRevId: rev0 }),
      });
      expect(branchRes.status).toBe(201);
      const branchJson = (await branchRes.json()) as {
        branch: { id: string };
        revision: { id: string };
      };
      expect(branchJson.branch.id).toBe("alt-draft");
      const altBranchRevId = branchJson.revision.id;

      // Viewer default: CAN view main HTML, CANNOT view history (403), CANNOT view alt-draft (403)
      const readerMainHtml = await fetch(`${relay.url}/s/paper-demo`, {
        headers: { "Cf-Access-Jwt-Assertion": readerJwt },
      });
      expect(readerMainHtml.status).toBe(200);
      const readerHistRes = await fetch(`${relay.url}/s/paper-demo/__prozen/history`, {
        headers: { "Cf-Access-Jwt-Assertion": readerJwt },
      });
      expect(readerHistRes.status).toBe(403);
      const readerRevRes = await fetch(
        `${relay.url}/s/paper-demo/__prozen/revisions/${encodeURIComponent(cpRevId)}`,
        { headers: { "Cf-Access-Jwt-Assertion": readerJwt } },
      );
      expect(readerRevRes.status).toBe(403);
      const readerAltHtml = await fetch(`${relay.url}/s/paper-demo?branch=alt-draft`, {
        headers: { "Cf-Access-Jwt-Assertion": readerJwt },
      });
      expect(readerAltHtml.status).toBe(403);

      // Reviewer (commenter) default: sees ONLY `main` and `main`'s history — `alt-draft` is hidden & blocked (403)!
      const revHistMainOnlyRes = await fetch(`${relay.url}/s/paper-demo/__prozen/history`, {
        headers: { "Cf-Access-Jwt-Assertion": reviewerJwt },
      });
      expect(revHistMainOnlyRes.status).toBe(200);
      const revHistMainOnly = (await revHistMainOnlyRes.json()) as RelayHistoryPayload;
      expect(revHistMainOnly.branches.map((b) => b.id)).toEqual(["main"]);
      expect(revHistMainOnly.revisions.some((r) => r.branchId === "alt-draft")).toBe(false);
      expect(revHistMainOnly.displayNames?.["reviewer@uni.edu"]).toBe("Dr. Reviewer");

      const revMainDetailRes = await fetch(
        `${relay.url}/s/paper-demo/__prozen/revisions/${encodeURIComponent(cpRevId)}`,
        { headers: { "Cf-Access-Jwt-Assertion": reviewerJwt } },
      );
      expect(revMainDetailRes.status).toBe(200);

      const revAltRevBlocked = await fetch(
        `${relay.url}/s/paper-demo/__prozen/revisions/${encodeURIComponent(altBranchRevId)}`,
        { headers: { "Cf-Access-Jwt-Assertion": reviewerJwt } },
      );
      expect(revAltRevBlocked.status).toBe(403);

      const revAltHtmlBlocked = await fetch(`${relay.url}/s/paper-demo?branch=alt-draft`, {
        headers: { "Cf-Access-Jwt-Assertion": reviewerJwt },
      });
      expect(revAltHtmlBlocked.status).toBe(403);

      const revAltSseBlocked = await fetch(
        `${relay.url}/s/paper-demo/__prozen/events?branch=alt-draft`,
        { headers: { "Cf-Access-Jwt-Assertion": reviewerJwt } },
      );
      expect(revAltSseBlocked.status).toBe(403);

      const revAltWsBlocked = await fetch(
        `${relay.url}/s/paper-demo/__prozen/ws?branch=alt-draft`,
        { headers: { "Cf-Access-Jwt-Assertion": reviewerJwt } },
      );
      expect(revAltWsBlocked.status).toBe(403);

      // Host inspects & updates access policy (`GET`/`PATCH /admin/sessions/:id/access`) to open all branches for commenters!
      const getAccessBefore = await fetch(`${relay.url}/admin/sessions/paper-demo/access`, {
        headers: { Authorization: `Bearer ${hostSecret}` },
      });
      expect(getAccessBefore.status).toBe(200);

      const patchAccessRes = await fetch(`${relay.url}/admin/sessions/paper-demo/access`, {
        method: "PATCH",
        headers: hostHeaders,
        body: JSON.stringify({ commenterBranches: "all" }),
      });
      expect(patchAccessRes.status).toBe(200);

      // Now Reviewer (commenter) CAN inspect full history across all branches, load alt-draft HTML, and switch to alt-draft WS!
      const revHistRes = await fetch(`${relay.url}/s/paper-demo/__prozen/history`, {
        headers: { "Cf-Access-Jwt-Assertion": reviewerJwt },
      });
      expect(revHistRes.status).toBe(200);
      const revHist = (await revHistRes.json()) as RelayHistoryPayload;
      expect(revHist.branches.map((b) => b.id)).toEqual(["main", "alt-draft"]);
      expect(revHist.displayNames?.["reviewer@uni.edu"]).toBe("Dr. Reviewer");

      const revAltRevOk = await fetch(
        `${relay.url}/s/paper-demo/__prozen/revisions/${encodeURIComponent(altBranchRevId)}`,
        { headers: { "Cf-Access-Jwt-Assertion": reviewerJwt } },
      );
      expect(revAltRevOk.status).toBe(200);

      const revAltHtml = await fetch(`${relay.url}/s/paper-demo?branch=alt-draft`, {
        headers: { "Cf-Access-Jwt-Assertion": reviewerJwt },
      });
      expect(revAltHtml.status).toBe(200);
      expect(await revAltHtml.text()).toContain('name="prozen-branch" content="alt-draft"');

      const revAltClient = await connectRelayWsClient(
        relay.url.replace("http://", "ws://") + "/s/paper-demo/__prozen/ws?branch=alt-draft",
        { "Cf-Access-Jwt-Assertion": reviewerJwt },
      );
      try {
        expect(revAltClient.connected.branchId).toBe("alt-draft");
        expect(revAltClient.connected.role).toBe("commenter");
        expect(revAltClient.connected.capabilities?.canViewAllBranches).toBe(true);
        expect(revAltClient.connected.user?.name).toBe("Dr. Reviewer");
        expect(revAltClient.connected.user?.email).toBe("reviewer@uni.edu");
      } finally {
        revAltClient.close();
      }

      // Meanwhile Viewer (`reader@uni.edu`) STILL has no history and no alt-draft access!
      const readerStillBlocked = await fetch(`${relay.url}/s/paper-demo/__prozen/history`, {
        headers: { "Cf-Access-Jwt-Assertion": readerJwt },
      });
      expect(readerStillBlocked.status).toBe(403);

      // Inspect history tree + simultaneous cross-branch editing presence!
      const bobAltUrl =
        relay.url.replace("http://", "ws://") + "/s/paper-demo/__prozen/ws?branch=alt-draft";
      const bobAltClient = await connectRelayWsClient(bobAltUrl, {
        "Cf-Access-Jwt-Assertion": bobJwt,
      });
      try {
        // Bob edits on alt-draft simultaneously while Alice is on main
        const bobAw = new awarenessProtocol.Awareness(bobAltClient.doc);
        bobAw.setLocalState({
          user: { name: "Bob", color: "#10b981", email: "bob@uni.edu" },
          editing: { file: "paper.qmd", startLine: 3, endLine: 4 },
        });
        bobAltClient.ws.send(encodeAwarenessUpdateFrame(bobAw, [bobAw.clientID]));

        // Alice receives live cross-branch `branch_presence` showing Bob editing on `alt-draft`!
        const presMsg = await aliceClient.waitForJson(
          (m) =>
            m.type === "branch_presence" &&
            m.activePeers.some((p) => p.branchId === "alt-draft" && p.editing?.startLine === 3),
        );
        expect(presMsg.type).toBe("branch_presence");

        const histRes = await fetch(`${relay.url}/s/paper-demo/__prozen/history`, {
          headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
        });
        const hist = (await histRes.json()) as RelayHistoryPayload;
        expect(hist.branches.map((b) => b.id)).toEqual(["main", "alt-draft"]);
        expect(
          hist.activePeers?.some((p) => p.branchId === "alt-draft" && p.email === "bob@uni.edu"),
        ).toBe(true);
        expect(
          hist.activePeers?.some((p) => p.branchId === "main" && p.email === "alice@uni.edu"),
        ).toBe(true);
        bobAw.destroy();
      } finally {
        bobAltClient.close();
      }

      // Host uploads updated figure V2 & pushes updated Pass-1 HTML -> connected browsers receive
      // sync_complete, ETag invalidates cached plot.svg, AND Alice's prose edit stays preserved!
      const figV2Bytes = new TextEncoder().encode("<svg>PLOT_V2</svg>");
      const figV2Sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", figV2Bytes)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      const putV2Res = await fetch(`${relay.url}/admin/assets/${figV2Sha}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${hostSecret}`, "Content-Type": "image/svg+xml" },
        body: figV2Bytes,
      });
      expect(putV2Res.status).toBe(201);

      const updRes = await fetch(`${relay.url}/admin/sessions/paper-demo/publish`, {
        method: "POST",
        headers: hostHeaders,
        body: JSON.stringify({
          html: '<html><head></head><body><img src="figs/plot.svg" /><p>Hello V2</p></body></html>',
          assets: { "figs/plot.svg": { sha256: figV2Sha, contentType: "image/svg+xml" } },
          manifest: { ...manifest, renderedAt: "2026-12-11T01:00:00Z" },
          files: { "paper.qmd": baseQmd },
          message: "Refreshed plots",
          updateAllBranches: true,
        }),
      });
      expect(updRes.status).toBe(200);
      const syncComplete = await aliceClient.waitForJson((m) => m.type === "sync_complete");
      expect(syncComplete.type).toBe("sync_complete");

      // Revalidating with old V1 ETag returns 200 with updated V2 figure & new ETag
      const figUpdatedRes = await fetch(`${relay.url}/s/paper-demo/assets/figs/plot.svg`, {
        headers: {
          "Cf-Access-Jwt-Assertion": aliceJwt,
          "If-None-Match": `"${figSha}"`,
        },
      });
      expect(figUpdatedRes.status).toBe(200);
      expect(figUpdatedRes.headers.get("etag")).toBe(`"${figV2Sha}"`);
      expect(await figUpdatedRes.text()).toBe("<svg>PLOT_V2</svg>");

      // Rollback main to rev0 and verify live clients revert non-destructively
      const rbRes = await fetch(`${relay.url}/s/paper-demo/__prozen/rollback`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": aliceJwt, "Content-Type": "application/json" },
        body: JSON.stringify({ branchId: "main", targetRevId: rev0 }),
      });
      expect(rbRes.status).toBe(200);
      expect(await bobClient.waitForText("paper.qmd", "Initial prose.")).toContain("Initial prose.");

      // Host pulls historical cpRevId (still intact!)
      const pullHist = await fetch(
        `${relay.url}/admin/sessions/paper-demo/pull?rev=${encodeURIComponent(cpRevId)}`,
        { headers: { Authorization: `Bearer ${hostSecret}` } },
      );
      expect(pullHist.status).toBe(200);
      const pullJson = (await pullHist.json()) as { currentFiles: Record<string, string> };
      expect(pullJson.currentFiles["paper.qmd"]).toContain("Alice live prose edit.");
    } finally {
      aliceClient.close();
      bobClient.close();
      revClient.close();
    }
  });

  test("SSE fallback (/events + /sync), ?token= HttpOnly cookie redirect, and session revocation", async () => {
    const hostSecret = "host-secret-sse-16chars";
    const editorToken = "cap-editor-secret-123";
    const relay = new BunRelayServer({
      port: 0,
      auth: { hostSecret, hostEmail: "owner@lab.org" },
      clientAssets: {
        clientJs: "/* js */",
        clientCss: "/* css */",
        katexCss: "/* katex */",
        getKatexFont: () => null,
      },
    });
    activeRelay = relay;

    const manifest: PreviewManifest = {
      version: MANIFEST_VERSION,
      rootFile: "doc.qmd",
      projectDir: "/doc",
      docDir: "/doc",
      renderedAt: "2026-12-11T00:00:00Z",
      watchedFiles: ["doc.qmd"],
      regions: {},
      cells: {},
      inlines: {},
      xrefs: {},
      citations: {},
    };
    const baseQmd = "# Doc\n\nOriginal line.\n\n```{python}\nx = 1\n```\n";

    const pub = await fetch(`${relay.url}/admin/sessions/sse-demo/publish`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hostSecret}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "sse-demo",
        rootFile: "doc.qmd",
        html: "<html><head></head><body><p>Doc</p></body></html>",
        manifest,
        files: { "doc.qmd": baseQmd },
        accessPolicy: {
          hostEmail: "owner@lab.org",
          editors: [],
          commenters: [],
          viewers: [],
          editToken: editorToken,
        },
      }),
    });
    expect(pub.status).toBe(201);

    // 1. Visiting with ?token= sets HttpOnly cookie and 302-redirects to clean URL
    const redirectRes = await fetch(`${relay.url}/s/sse-demo?token=${editorToken}`, {
      redirect: "manual",
    });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.get("location")).toBe("/s/sse-demo");
    const setCookie = redirectRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("prozen_session_token=");
    expect(setCookie).toContain("HttpOnly");
    const cookieHeader = setCookie.split(";")[0]!;

    // 2. Connect via SSE using only the HttpOnly cookie
    const abortCtrl = new AbortController();
    const sseRes = await fetch(`${relay.url}/s/sse-demo/__prozen/events?branch=main`, {
      headers: { Cookie: cookieHeader },
      signal: abortCtrl.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sseClientId: number | null = null;
    const sseDoc = new Y.Doc();

    const readUntil = async (pred: () => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pred()) {
        const rem = deadline - Date.now();
        if (rem <= 0) throw new Error("SSE read timeout");
        const chunk = await Promise.race([
          reader.read(),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("SSE chunk timeout")), rem)),
        ]);
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let idx = buffer.indexOf("\n\n");
        while (idx !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let evName = "message";
          let data = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (evName === "session") {
            sseClientId = (JSON.parse(data) as { clientId: number }).clientId;
          } else if (evName === "bin") {
            const raw = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
            const dec = decoding.createDecoder(raw);
            const msgType = decoding.readVarUint(dec);
            if (msgType === CRDT_MSG_SYNC) {
              const enc = encoding.createEncoder();
              encoding.writeVarUint(enc, CRDT_MSG_SYNC);
              syncProtocol.readSyncMessage(dec, enc, sseDoc, "remote");
            }
          }
          idx = buffer.indexOf("\n\n");
        }
      }
    };

    try {
      await readUntil(() => sseClientId !== null);
      // Complete SyncStep1 over POST /__prozen/sync
      const step1Res = await fetch(
        `${relay.url}/s/sse-demo/__prozen/sync?branch=main&clientId=${sseClientId}`,
        {
          method: "POST",
          headers: { Cookie: cookieHeader, "Content-Type": "application/octet-stream" },
          body: new Uint8Array(encodeSyncStep1Frame(sseDoc)),
        },
      );
      expect(step1Res.status).toBe(204);
      await readUntil(() => (getFilesMap(sseDoc).get("doc.qmd")?.toString() ?? "").includes("Original line."));

      // Send a prose edit via POST /__prozen/sync
      const updatePromise = new Promise<Uint8Array>((resolve) => {
        sseDoc.once("update", (u) => resolve(u));
      });
      applyTextDiffToYText(
        getOrCreateFileText(sseDoc, "doc.qmd"),
        baseQmd.replace("Original line.", "Edited over SSE!"),
      );
      const uBytes = await updatePromise;
      const pushRes = await fetch(
        `${relay.url}/s/sse-demo/__prozen/sync?branch=main&clientId=${sseClientId}`,
        {
          method: "POST",
          headers: { Cookie: cookieHeader, "Content-Type": "application/octet-stream" },
          body: new Uint8Array(encodeSyncUpdateFrame(uBytes)),
        },
      );
      expect(pushRes.status).toBe(204);

      // Attempting JSON render command over POST /__prozen/sync is blocked with 403
      const blockedCmd = await fetch(
        `${relay.url}/s/sse-demo/__prozen/sync?branch=main&clientId=${sseClientId}`,
        {
          method: "POST",
          headers: { Cookie: cookieHeader, "Content-Type": "application/json" },
          body: JSON.stringify({ type: "render_request" }),
        },
      );
      expect(blockedCmd.status).toBe(403);

      // Pull confirms SSE edit persisted
      const pullRes = await fetch(`${relay.url}/admin/sessions/sse-demo/pull`, {
        headers: { Authorization: `Bearer ${hostSecret}` },
      });
      const pullData = (await pullRes.json()) as { currentFiles: Record<string, string> };
      expect(pullData.currentFiles["doc.qmd"]).toContain("Edited over SSE!");

      // Two anonymous token peers are disambiguated as Collaborator #1 / #2 until they set names,
      // and X-Prozen-User-Name is honored in token mode for checkpoints!
      const wsTokenUrl =
        relay.url.replace("http://", "ws://") +
        `/s/sse-demo/__prozen/ws?branch=main&token=${encodeURIComponent(editorToken)}`;
      const peer2 = await connectRelayWsClient(wsTokenUrl, {});
      try {
        const hist1 = (await (
          await fetch(`${relay.url}/s/sse-demo/__prozen/history`, {
            headers: { Cookie: cookieHeader },
          })
        ).json()) as RelayHistoryPayload;
        const peerNames = (hist1.activePeers ?? []).map((p) => p.name).sort();
        expect(peerNames).toEqual(["Collaborator #1", "Collaborator #2"]);

        // Once peer2 announces a display name via Awareness, it replaces the generic label live
        const p2Aw = new awarenessProtocol.Awareness(peer2.doc);
        p2Aw.setLocalState({ user: { name: "Callum", color: "#2563eb" } });
        peer2.ws.send(encodeAwarenessUpdateFrame(p2Aw, [p2Aw.clientID]));
        await new Promise((r) => setTimeout(r, 40));

        const hist2 = (await (
          await fetch(`${relay.url}/s/sse-demo/__prozen/history`, {
            headers: { Cookie: cookieHeader },
          })
        ).json()) as RelayHistoryPayload;
        expect((hist2.activePeers ?? []).some((p) => p.name === "Callum")).toBe(true);

        const cpTok = (await (
          await fetch(`${relay.url}/s/sse-demo/__prozen/checkpoints`, {
            method: "POST",
            headers: {
              Cookie: cookieHeader,
              "Content-Type": "application/json",
              "X-Prozen-User-Name": "Callum",
            },
            body: JSON.stringify({ branchId: "main", message: "Named token checkpoint" }),
          })
        ).json()) as { revision: { authors: string[] } };
        expect(cpTok.revision.authors).toContain("Callum");
        p2Aw.destroy();
      } finally {
        peer2.close();
      }
    } finally {
      abortCtrl.abort();
      sseDoc.destroy();
    }

    // 3. Revoke session -> collaborator access immediately returns 410 Gone
    const delRes = await fetch(`${relay.url}/admin/sessions/sse-demo`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${hostSecret}` },
    });
    expect(delRes.status).toBe(200);
    const afterRevoke = await fetch(`${relay.url}/s/sse-demo`, {
      headers: { Cookie: cookieHeader },
    });
    expect(afterRevoke.status).toBe(410);
  });

  test("CfR2AssetStore streams uploads and downloads directly without buffering via arrayBuffer()", async () => {
    const stored = new Map<string, { body: Uint8Array; contentType: string }>();
    let sawPutStream = false;

    const mockBucket: CfR2Bucket = {
      async head(key) {
        return stored.has(key) ? { key } : null;
      },
      async put(key, value, options) {
        let bytes: Uint8Array;
        if (value instanceof ReadableStream) {
          sawPutStream = true;
          bytes = new Uint8Array(await new Response(value).arrayBuffer());
        } else if (value instanceof Uint8Array) {
          bytes = value;
        } else if (value instanceof ArrayBuffer) {
          bytes = new Uint8Array(value);
        } else {
          bytes = new TextEncoder().encode(value);
        }
        stored.set(key, {
          body: bytes,
          contentType: options?.httpMetadata?.contentType ?? "application/octet-stream",
        });
      },
      async get(key) {
        const entry = stored.get(key);
        if (!entry) return null;
        return {
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(entry.body);
              controller.close();
            },
          }),
          size: entry.body.byteLength,
          httpMetadata: { contentType: entry.contentType },
          async arrayBuffer() {
            throw new Error("arrayBuffer() must not be called during streaming download");
          },
        };
      },
      async delete(key) {
        for (const k of Array.isArray(key) ? key : [key]) {
          stored.delete(k);
        }
      },
    };

    const store = new CfR2AssetStore(mockBucket);
    const payload = new TextEncoder().encode("<svg>STREAMED_FIGURE</svg>");
    const uploadStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });

    await store.putStream("blob/test-stream", uploadStream, "image/svg+xml");
    expect(sawPutStream).toBe(true);

    const streamed = await store.getStream("blob/test-stream");
    expect(streamed).not.toBeNull();
    expect(streamed!.contentType).toBe("image/svg+xml");
    expect(streamed!.size).toBe(payload.byteLength);
    expect(await new Response(streamed!.body).text()).toBe("<svg>STREAMED_FIGURE</svg>");
  });

  test("RelaySessionController preserves peer displayName and editing location across Durable Object hibernation", () => {
    const sql = new BunSqliteStorage(":memory:");
    const store = new RelaySessionStore(sql, { onBroadcastBinary: () => {} });
    const ctrl = new RelaySessionController({
      store,
      assets: new MemoryAssetStore(),
      clientAssets: {
        clientJs: "",
        clientCss: "",
        katexCss: "",
        getKatexFont: () => null,
      },
      auth: { hostSecret: "hibernation-test-secret-16" },
    });

    try {
      // Simulate a WebSocket restored from Cloudflare DO `ws.deserializeAttachment()` after hibernation
      // (in-memory `rt.awareness` is completely empty, only `peer.presence` was persisted in attachment!)
      ctrl.registerWsPeer(
        {
          id: "ws-hibernated-1",
          branchId: "test-branch",
          actor: {
            role: "editor",
            name: "Collaborator",
            capabilities: {
              canEdit: true,
              canComment: true,
              canCheckpoint: true,
              canRollback: true,
              canBranch: true,
              canResync: false,
              canFullRender: false,
            },
            authMethod: "token",
          },
          crdt: true,
          presence: {
            displayName: "Callum",
            color: "#2563eb",
            editing: { file: "paper.qmd", startLine: 14, endLine: 18 },
          },
          sendText: () => {},
          sendBinary: () => {},
          close: () => {},
        },
        true,
      );

      const peers = ctrl.getActiveBranchPresence();
      expect(peers.length).toBe(1);
      expect(peers[0]!.name).toBe("Callum");
      expect(peers[0]!.color).toBe("#2563eb");
      expect(peers[0]!.branchId).toBe("test-branch");
      expect(peers[0]!.editing).toEqual({ file: "paper.qmd", startLine: 14, endLine: 18 });
    } finally {
      store.close();
      sql.close();
    }
  });
});
