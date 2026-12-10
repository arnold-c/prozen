import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ServerToClientMessage,
  CRDT_MSG_AWARENESS,
  CRDT_MSG_SYNC,
  Y,
  awarenessProtocol,
  decoding,
  encodeAwarenessUpdateFrame,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encoding,
  getFilesMap,
  syncProtocol,
} from "@prozen/shared";
import { getBundledAssets } from "../cli/src/assets.ts";
import { extractManifest } from "../cli/src/manifest.ts";
import { buildShadowDocument } from "../cli/src/quarto.ts";
import { ProzenServer } from "../cli/src/server.ts";

const fixtureSrc = resolve(import.meta.dir, "../fixtures/basic-paper");

interface TestCrdtClient {
  ws: WebSocket;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  synced: Promise<void>;
  close: () => void;
}

async function connectCrdtClient(port: number, userName: string): Promise<TestCrdtClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/__prozen/ws`);
  ws.binaryType = "arraybuffer";

  const doc = new Y.Doc();
  const awareness = new awarenessProtocol.Awareness(doc);
  const REMOTE = Symbol("remote");

  let resolveSynced!: () => void;
  const synced = new Promise<void>((r) => {
    resolveSynced = r;
  });

  doc.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE && ws.readyState === WebSocket.OPEN) {
      ws.send(encodeSyncUpdateFrame(update));
    }
  });

  awareness.on(
    "update",
    (changes: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      if (origin !== REMOTE && ws.readyState === WebSocket.OPEN) {
        ws.send(
          encodeAwarenessUpdateFrame(awareness, [
            ...changes.added,
            ...changes.updated,
            ...changes.removed,
          ]),
        );
      }
    },
  );

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") {
      const msg = JSON.parse(ev.data) as ServerToClientMessage;
      if (msg.type === "connected" && msg.crdt) {
        awareness.setLocalState({ user: { name: userName, color: "#2563eb" }, editing: null });
        ws.send(encodeSyncStep1Frame(doc));
        ws.send(encodeAwarenessUpdateFrame(awareness, [awareness.clientID]));
      }
      return;
    }

    if (ev.data instanceof ArrayBuffer) {
      const bytes = new Uint8Array(ev.data);
      const dec = decoding.createDecoder(bytes);
      const msgType = decoding.readVarUint(dec);
      if (msgType === CRDT_MSG_SYNC) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, CRDT_MSG_SYNC);
        const subType = syncProtocol.readSyncMessage(dec, enc, doc, REMOTE);
        if (encoding.length(enc) > 1) {
          ws.send(encoding.toUint8Array(enc));
        }
        if (subType === syncProtocol.messageYjsSyncStep2) {
          resolveSynced();
        }
      } else if (msgType === CRDT_MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(dec);
        awarenessProtocol.applyAwarenessUpdate(awareness, update, REMOTE);
      }
    }
  });

  await new Promise<void>((r) => ws.addEventListener("open", () => r()));
  ws.send(JSON.stringify({ type: "hello", role: "browser", crdt: true }));
  await synced;

  return {
    ws,
    doc,
    awareness,
    synced,
    close: () => {
      awareness.destroy();
      doc.destroy();
      ws.close();
    },
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(15);
  }
}

describe("ProzenServer CRDT multi-client sync, disk persistence, and external editor bridging", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  test("syncs edits live between two CRDT browser clients, persists to disk, merges disk/editor diffs, and tracks awareness", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "prozen-crdt-e2e-"));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));

    const paperDir = join(workDir, "paper");
    cpSync(fixtureSrc, paperDir, { recursive: true });
    const rootQmd = join(paperDir, "paper.qmd");
    const introQmd = join(paperDir, "sections", "_intro.qmd");

    const shadow = buildShadowDocument(rootQmd);
    const pass1Html = `<!doctype html><html><body><main>Pass 1</main></body></html>`;
    const manifest = extractManifest(shadow, pass1Html, null);

    let fullRenderObservedContent = "";
    const server = new ProzenServer({
      port: 0,
      htmlContent: pass1Html,
      manifest,
      serveRoot: workDir,
      watchedFiles: shadow.watchedFiles,
      watchedQmdFiles: shadow.watchedQmdFiles,
      watchedBibFiles: shadow.watchedBibFiles,
      diskWriteDebounceMs: 60,
      assets: getBundledAssets(),
      onFullRender: async () => {
        fullRenderObservedContent = readFileSync(introQmd, "utf8");
        return { durationMs: 5 };
      },
      onResync: async () => ({
        htmlContent: pass1Html,
        manifest,
        watchedFiles: shadow.watchedFiles,
        watchedQmdFiles: shadow.watchedQmdFiles,
        watchedBibFiles: shadow.watchedBibFiles,
      }),
    });
    cleanups.push(() => server.close());

    // Connect two CRDT browser tabs (simulating multi-user editing)
    const clientA = await connectCrdtClient(server.port, "Alice");
    cleanups.push(() => clientA.close());
    const clientB = await connectCrdtClient(server.port, "Bob");
    cleanups.push(() => clientB.close());

    const introA = getFilesMap(clientA.doc).get("sections/_intro.qmd")!;
    const introB = getFilesMap(clientB.doc).get("sections/_intro.qmd")!;
    expect(introA).toBeDefined();
    expect(introB).toBeDefined();
    expect(introA.toString()).toBe(introB.toString());

    // 1. Awareness propagates between Alice & Bob
    clientA.awareness.setLocalState({
      user: { name: "Alice", color: "#2563eb" },
      editing: { file: "sections/_intro.qmd", startLine: 1, endLine: 2 },
    });
    await waitUntil(() => {
      for (const [cid, st] of clientB.awareness.getStates().entries()) {
        if (cid !== clientB.awareness.clientID && (st as { user?: { name?: string } }).user?.name === "Alice") {
          return true;
        }
      }
      return false;
    });

    // 2. Concurrent edits from Alice and Bob converge across both clients AND persist to disk
    introA.insert(0, "<!-- Alice -->\n");
    introB.insert(introB.length, "\nBob trailing paragraph.\n");

    await waitUntil(() => introA.toString() === introB.toString() && introA.toString().includes("Bob trailing"));
    await waitUntil(() => readFileSync(introQmd, "utf8").includes("Bob trailing paragraph."));

    expect(readFileSync(introQmd, "utf8")).toContain("<!-- Alice -->");
    expect(readFileSync(introQmd, "utf8")).toContain("Bob trailing paragraph.");

    // 3. Immediate full render flushes any pending debounced write BEFORE running Quarto!
    introA.insert(introA.length, "Flushed before render!");
    await Bun.sleep(15); // ensure update reached server before debounce expires
    await server.triggerFullRender();
    expect(fullRenderObservedContent).toContain("Flushed before render!");

    // 4. External disk save (Zed/Neovim save) merges cleanly into CRDT browsers
    const diskUpdated = readFileSync(introQmd, "utf8") + "\nSaved externally from Zed.\n";
    writeFileSync(introQmd, diskUpdated, "utf8");
    await waitUntil(() => introB.toString().includes("Saved externally from Zed."));
    expect(introA.toString()).toContain("Saved externally from Zed.");

    // 5. External live editor POST /api/buffer (Neovim unsaved buffer) streams into CRDT without clobbering disk
    const nvimContent = introA.toString() + "\nUnsaved Neovim line.\n";
    const bufRes = await fetch(`${server.url}/api/buffer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file: introQmd, content: nvimContent, cursorLine: 1 }),
    });
    expect(bufRes.status).toBe(200);
    await waitUntil(() => introB.toString().includes("Unsaved Neovim line."));
    expect(readFileSync(introQmd, "utf8")).not.toContain("Unsaved Neovim line.");

    // 6. Disconnecting Alice cleans up her awareness state for Bob
    clientA.close();
    await waitUntil(() => {
      for (const [cid, st] of clientB.awareness.getStates().entries()) {
        if (cid !== clientB.awareness.clientID && (st as { user?: { name?: string } }).user?.name === "Alice") {
          return false;
        }
      }
      return true;
    });
  });

  test("read-only mode (browserEdit: false) serves CRDT reads while blocking browser mutations", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "prozen-ro-e2e-"));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));

    const paperDir = join(workDir, "paper");
    cpSync(fixtureSrc, paperDir, { recursive: true });
    const rootQmd = join(paperDir, "paper.qmd");
    const introQmd = join(paperDir, "sections", "_intro.qmd");
    const originalDisk = readFileSync(introQmd, "utf8");

    const shadow = buildShadowDocument(rootQmd);
    const pass1Html = `<!doctype html><html><body><main>Pass 1</main></body></html>`;
    const manifest = extractManifest(shadow, pass1Html, null);

    const server = new ProzenServer({
      port: 0,
      htmlContent: pass1Html,
      manifest,
      serveRoot: workDir,
      watchedFiles: shadow.watchedFiles,
      watchedQmdFiles: shadow.watchedQmdFiles,
      watchedBibFiles: shadow.watchedBibFiles,
      browserEdit: false,
      diskWriteDebounceMs: 30,
      assets: getBundledAssets(),
      onResync: async () => ({
        htmlContent: pass1Html,
        manifest,
        watchedFiles: shadow.watchedFiles,
        watchedQmdFiles: shadow.watchedQmdFiles,
        watchedBibFiles: shadow.watchedBibFiles,
      }),
    });
    cleanups.push(() => server.close());

    const client = await connectCrdtClient(server.port, "Guest");
    cleanups.push(() => client.close());

    const intro = getFilesMap(client.doc).get("sections/_intro.qmd")!;
    expect(intro.toString()).toBe(originalDisk.replace(/\r\n?/g, "\n"));

    // Attempt mutation from browser client -> must be ignored by server
    intro.insert(0, "UNAUTHORIZED ");
    await Bun.sleep(100);
    expect(server.crdtStore.getFileContent("sections/_intro.qmd")).toBe(
      originalDisk.replace(/\r\n?/g, "\n"),
    );
    expect(readFileSync(introQmd, "utf8")).toBe(originalDisk);
  });

  test("HTTP/2-safe SSE + POST fallback syncs CRDT edits and staleFiles bidirectionally with localhost WS clients", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "prozen-sse-e2e-"));
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }));

    const paperDir = join(workDir, "paper");
    cpSync(fixtureSrc, paperDir, { recursive: true });
    const rootQmd = join(paperDir, "paper.qmd");
    const introQmd = join(paperDir, "sections", "_intro.qmd");

    const shadow = buildShadowDocument(rootQmd);
    const pass1Html = `<!doctype html><html><body><main>Pass 1</main></body></html>`;
    const manifest = extractManifest(shadow, pass1Html, null);

    const server = new ProzenServer({
      port: 0,
      htmlContent: pass1Html,
      manifest,
      serveRoot: workDir,
      watchedFiles: shadow.watchedFiles,
      watchedQmdFiles: shadow.watchedQmdFiles,
      watchedBibFiles: shadow.watchedBibFiles,
      diskWriteDebounceMs: 40,
      assets: getBundledAssets(),
      onResync: async () => ({
        htmlContent: pass1Html,
        manifest,
        watchedFiles: shadow.watchedFiles,
        watchedQmdFiles: shadow.watchedQmdFiles,
        watchedBibFiles: shadow.watchedBibFiles,
      }),
    });
    cleanups.push(() => server.close());

    // 1. Localhost WS client connects and edits sections/_intro.qmd BEFORE remote SSE client connects
    const wsClient = await connectCrdtClient(server.port, "Localhost");
    cleanups.push(() => wsClient.close());
    const wsIntro = getFilesMap(wsClient.doc).get("sections/_intro.qmd")!;
    wsIntro.insert(0, "LOCAL_EDIT_FIRST\n");
    await waitUntil(() => readFileSync(introQmd, "utf8").includes("LOCAL_EDIT_FIRST"));

    // 2. Remote SSE client connects via GET /__prozen/events + POST /__prozen/sync
    const sseDoc = new Y.Doc();
    const sseRemoteOrigin = Symbol("sse-remote");
    const abortCtrl = new AbortController();
    cleanups.push(() => {
      abortCtrl.abort();
      sseDoc.destroy();
    });

    const sseRes = await fetch(`${server.url}/__prozen/events`, { signal: abortCtrl.signal });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");

    let sseClientId: number | null = null;
    let receivedStaleFiles: string[] = [];
    let sseSynced = false;

    const postBinary = async (frame: Uint8Array) => {
      if (sseClientId === null) return;
      const r = await fetch(`${server.url}/__prozen/sync?clientId=${sseClientId}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: frame.slice(),
      });
      expect(r.status).toBe(204);
    };

    sseDoc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== sseRemoteOrigin) {
        void postBinary(encodeSyncUpdateFrame(update));
      }
    });

    // Pump SSE events in the background
    const reader = sseRes.body!.getReader();
    const textDecoder = new TextDecoder();
    void (async () => {
      let buf = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += textDecoder.decode(value, { stream: true });
          const frames = buf.split("\n\n");
          buf = frames.pop() ?? "";
          for (const raw of frames) {
            let evName = "message";
            let dataLine = "";
            for (const line of raw.split("\n")) {
              if (line.startsWith("event:")) evName = line.slice(6).trim();
              else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
            }
            if (!dataLine) continue;
            if (evName === "session") {
              sseClientId = (JSON.parse(dataLine) as { clientId: number }).clientId;
            } else if (evName === "json") {
              const msg = JSON.parse(dataLine) as ServerToClientMessage;
              if (msg.type === "connected") {
                receivedStaleFiles = msg.staleFiles ?? [];
                await postBinary(encodeSyncStep1Frame(sseDoc));
              }
            } else if (evName === "bin") {
              const bytes = new Uint8Array(Buffer.from(dataLine, "base64"));
              const dec = decoding.createDecoder(bytes);
              const msgType = decoding.readVarUint(dec);
              if (msgType === CRDT_MSG_SYNC) {
                const enc = encoding.createEncoder();
                encoding.writeVarUint(enc, CRDT_MSG_SYNC);
                const sub = syncProtocol.readSyncMessage(dec, enc, sseDoc, sseRemoteOrigin);
                if (encoding.length(enc) > 1) {
                  await postBinary(encoding.toUint8Array(enc));
                }
                if (sub === syncProtocol.messageYjsSyncStep2) {
                  sseSynced = true;
                }
              }
            }
          }
        }
      } catch {
        // Aborted on cleanup
      }
    })();

    // Verify SSE remote client receives staleFiles and existing localhost edit on connect
    await waitUntil(() => sseSynced);
    expect(receivedStaleFiles).toContain("sections/_intro.qmd");
    const sseIntro = getFilesMap(sseDoc).get("sections/_intro.qmd")!;
    expect(sseIntro.toString()).toContain("LOCAL_EDIT_FIRST");

    // 3. Remote SSE client edits -> syncs live to localhost WS client AND persists to disk!
    sseIntro.insert(sseIntro.length, "\nREMOTE_SSE_EDIT\n");
    await waitUntil(() => wsIntro.toString().includes("REMOTE_SSE_EDIT"));
    await waitUntil(() => readFileSync(introQmd, "utf8").includes("REMOTE_SSE_EDIT"));

    // 4. Localhost WS client edits -> syncs live to remote SSE client!
    wsIntro.insert(wsIntro.length, "LOCAL_FOLLOWUP\n");
    await waitUntil(() => sseIntro.toString().includes("LOCAL_FOLLOWUP"));
    expect(sseIntro.toString()).toBe(wsIntro.toString());
  });
});
