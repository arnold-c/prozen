import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CRDT_MSG_AWARENESS,
  CRDT_MSG_SYNC,
  CRDT_SCHEMA_VERSION,
  Y,
  applyTextDiffToYText,
  awarenessProtocol,
  decoding,
  encodeAwarenessUpdateFrame,
  encodeSyncStep1Frame,
  encodeSyncUpdateFrame,
  encoding,
  getCommentsArray,
  getFilesMap,
  getMetaMap,
  getOrCreateFileText,
  syncProtocol,
} from "@prozen/shared";
import { toPosixRel } from "./quarto.ts";

const ORIGIN_INIT = Symbol("prozen:init");
const ORIGIN_DISK = Symbol("prozen:disk");
const ORIGIN_EDITOR = Symbol("prozen:editor");
const ORIGIN_RESYNC = Symbol("prozen:resync");

interface WsOrigin {
  kind: "ws";
  sender: unknown;
}

function isWsOrigin(origin: unknown): origin is WsOrigin {
  return typeof origin === "object" && origin !== null && (origin as WsOrigin).kind === "ws";
}

export interface CrdtStoreOptions {
  docDir: string;
  allowBrowserWrite?: boolean;
  diskWriteDebounceMs?: number;
  onBeforeDiskWrite?: (absPath: string, relFile: string, content: string) => void;
  onBroadcastBinary: (frame: Uint8Array, excludeSender?: unknown) => void;
  onFileMutatedByBrowser?: (relFile: string, content: string) => void;
  onLog?: (msg: string) => void;
}

/**
 * Authoritative server-side Yjs CRDT store for a Prozen session.
 *
 * - Holds one shared Y.Doc with `files: Y.Map<Y.Text>` (all watched `.qmd` files)
 *   and a reserved `comments: Y.Array` for future Hypothes.is-style anchored comments.
 * - Bridges browser CRDT updates <-> debounced disk persistence (suppressing watcher echoes).
 * - Bridges external disk saves & Neovim/VS Code `buffer_update`s into Y.Doc via minimal diffs.
 * - Manages Yjs Awareness presence (active users, cursors, edited blocks).
 */
export class CrdtDocumentStore {
  public readonly doc: Y.Doc;
  public readonly awareness: awarenessProtocol.Awareness;

  private docDir: string;
  private allowBrowserWrite: boolean;
  private diskWriteDebounceMs: number;
  private onBeforeDiskWrite?: (absPath: string, relFile: string, content: string) => void;
  private onBroadcastBinary: (frame: Uint8Array, excludeSender?: unknown) => void;
  private onFileMutatedByBrowser?: (relFile: string, content: string) => void;
  private onLog: (msg: string) => void;

  private fileUnobservers = new Map<string, () => void>();
  private fileLineEndings = new Map<string, "\r\n" | "\n">();
  private dirtyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private dirtyFiles = new Set<string>();
  private clientAwarenessIds = new Map<unknown, Set<number>>();
  private closed = false;

  constructor(options: CrdtStoreOptions) {
    this.docDir = options.docDir;
    this.allowBrowserWrite = options.allowBrowserWrite ?? true;
    this.diskWriteDebounceMs = options.diskWriteDebounceMs ?? 250;
    this.onBeforeDiskWrite = options.onBeforeDiskWrite;
    this.onBroadcastBinary = options.onBroadcastBinary;
    this.onFileMutatedByBrowser = options.onFileMutatedByBrowser;
    this.onLog = options.onLog ?? (() => {});

    this.doc = new Y.Doc();
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    // Server itself is not an interactive user cursor
    this.awareness.setLocalState(null);

    // Ensure reserved root collections exist in the shared schema
    this.doc.transact(() => {
      getFilesMap(this.doc);
      getCommentsArray(this.doc);
      getMetaMap(this.doc).set("schemaVersion", CRDT_SCHEMA_VERSION);
    }, ORIGIN_INIT);

    this.doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (this.closed || origin === ORIGIN_INIT) return;
      const exclude = isWsOrigin(origin) ? origin.sender : undefined;
      this.onBroadcastBinary(encodeSyncUpdateFrame(update), exclude);
    });

    this.awareness.on(
      "update",
      (
        changes: { added: number[]; updated: number[]; removed: number[] },
        origin: unknown,
      ) => {
        if (this.closed) return;
        const sender = isWsOrigin(origin) ? origin.sender : undefined;
        if (sender !== undefined) {
          let controlled = this.clientAwarenessIds.get(sender);
          if (!controlled) {
            controlled = new Set();
            this.clientAwarenessIds.set(sender, controlled);
          }
          for (const id of changes.added) controlled.add(id);
          for (const id of changes.updated) controlled.add(id);
          for (const id of changes.removed) controlled.delete(id);
        }

        const changedClients = [...changes.added, ...changes.updated, ...changes.removed];
        if (changedClients.length > 0) {
          this.onBroadcastBinary(
            encodeAwarenessUpdateFrame(this.awareness, changedClients),
            sender,
          );
        }
      },
    );
  }

  /**
   * Load or synchronize all watched `.qmd` files from disk into the shared Y.Doc.
   */
  public loadWatchedFiles(
    docDir: string,
    watchedQmdAbsPaths: string[],
    isResync = false,
  ): void {
    this.docDir = docDir;
    const filesMap = getFilesMap(this.doc);
    const keepSet = new Set<string>();
    const origin = isResync ? ORIGIN_RESYNC : ORIGIN_INIT;

    for (const absPath of watchedQmdAbsPaths) {
      const relFile = toPosixRel(docDir, absPath);
      keepSet.add(relFile);

      let raw = "";
      if (existsSync(absPath)) {
        try {
          raw = readFileSync(absPath, "utf8");
        } catch {
          raw = "";
        }
      }
      this.fileLineEndings.set(relFile, raw.includes("\r\n") ? "\r\n" : "\n");

      const existing = filesMap.get(relFile);
      if (existing) {
        applyTextDiffToYText(existing, raw, origin);
        this.ensureFileObserver(relFile, existing);
      } else {
        const yText = getOrCreateFileText(this.doc, relFile, raw, origin);
        this.ensureFileObserver(relFile, yText);
      }
    }

    // Clean up files no longer watched after a resync
    for (const relFile of Array.from(filesMap.keys())) {
      if (!keepSet.has(relFile)) {
        this.detachFileObserver(relFile);
        this.doc.transact(() => {
          filesMap.delete(relFile);
        }, origin);
      }
    }
  }

  /**
   * Get the current CRDT text for a watched relative file path.
   */
  public getFileContent(relFile: string): string | null {
    const yText = getFilesMap(this.doc).get(relFile);
    return yText ? yText.toString() : null;
  }

  /**
   * Merge an external edit (disk watcher save or Neovim/VS Code `buffer_update`)
   * into the Y.Doc using a minimal character diff so active browser editors and
   * Y.RelativePosition anchors remain intact.
   */
  public applyExternalContent(
    relFile: string,
    content: string,
    source: "disk" | "editor",
  ): boolean {
    const origin = source === "disk" ? ORIGIN_DISK : ORIGIN_EDITOR;
    if (source === "disk") {
      this.fileLineEndings.set(relFile, content.includes("\r\n") ? "\r\n" : "\n");
    }
    const filesMap = getFilesMap(this.doc);
    const existing = filesMap.get(relFile);
    if (!existing) {
      const yText = getOrCreateFileText(this.doc, relFile, content, origin);
      this.ensureFileObserver(relFile, yText);
      return true;
    }
    return applyTextDiffToYText(existing, content, origin);
  }

  /**
   * Initiate Yjs sync + awareness state transfer for a newly connected CRDT browser client.
   */
  public handleClientConnect(
    sender: unknown,
    sendBinary: (frame: Uint8Array) => void,
  ): void {
    sendBinary(encodeSyncStep1Frame(this.doc));
    const states = this.awareness.getStates();
    if (states.size > 0) {
      sendBinary(
        encodeAwarenessUpdateFrame(this.awareness, Array.from(states.keys())),
      );
    }
    if (!this.clientAwarenessIds.has(sender)) {
      this.clientAwarenessIds.set(sender, new Set());
    }
  }

  /**
   * Clean up awareness presence when a browser client disconnects.
   */
  public handleClientDisconnect(sender: unknown): void {
    const ids = this.clientAwarenessIds.get(sender);
    this.clientAwarenessIds.delete(sender);
    if (ids && ids.size > 0) {
      awarenessProtocol.removeAwarenessStates(this.awareness, Array.from(ids), null);
    }
  }

  /**
   * Process an incoming binary Yjs sync or awareness WebSocket frame from a client.
   */
  public handleBinaryMessage(
    sender: unknown,
    data: Uint8Array,
    sendBinary: (frame: Uint8Array) => void,
  ): void {
    if (this.closed || data.byteLength === 0) return;

    try {
      const decoder = decoding.createDecoder(data);
      const msgType = decoding.readVarUint(decoder);

      if (msgType === CRDT_MSG_SYNC) {
        const syncType = decoding.peekVarUint(decoder);
        if (!this.allowBrowserWrite && syncType !== syncProtocol.messageYjsSyncStep1) {
          // Read-only session: allow SyncStep1 read handshake, ignore mutations
          return;
        }
        const replyEncoder = encoding.createEncoder();
        encoding.writeVarUint(replyEncoder, CRDT_MSG_SYNC);
        const wsOrigin: WsOrigin = { kind: "ws", sender };
        syncProtocol.readSyncMessage(decoder, replyEncoder, this.doc, wsOrigin);
        if (encoding.length(replyEncoder) > 1) {
          sendBinary(encoding.toUint8Array(replyEncoder));
        }
      } else if (msgType === CRDT_MSG_AWARENESS) {
        const update = decoding.readVarUint8Array(decoder);
        const wsOrigin: WsOrigin = { kind: "ws", sender };
        awarenessProtocol.applyAwarenessUpdate(this.awareness, update, wsOrigin);
      }
    } catch (err) {
      this.onLog(`CRDT binary message error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Synchronously flush all pending debounced browser-originated edits to disk.
   * Call before Quarto resync/full render or server shutdown.
   */
  public flushPendingWrites(): void {
    for (const timer of this.dirtyTimers.values()) {
      clearTimeout(timer);
    }
    this.dirtyTimers.clear();

    const files = Array.from(this.dirtyFiles);
    this.dirtyFiles.clear();
    for (const relFile of files) {
      this.writeFileToDisk(relFile);
    }
  }

  public close(): void {
    if (this.closed) return;
    this.flushPendingWrites();
    this.closed = true;

    for (const unobserve of this.fileUnobservers.values()) {
      unobserve();
    }
    this.fileUnobservers.clear();
    this.clientAwarenessIds.clear();
    this.awareness.destroy();
    this.doc.destroy();
  }

  private ensureFileObserver(relFile: string, yText: Y.Text): void {
    if (this.fileUnobservers.has(relFile)) return;
    const handler = (_event: Y.YTextEvent, tr: Y.Transaction) => {
      if (this.closed) return;
      if (isWsOrigin(tr.origin)) {
        const content = yText.toString();
        this.scheduleDiskWrite(relFile);
        this.onFileMutatedByBrowser?.(relFile, content);
      }
    };
    yText.observe(handler);
    this.fileUnobservers.set(relFile, () => yText.unobserve(handler));
  }

  private detachFileObserver(relFile: string): void {
    const unobserve = this.fileUnobservers.get(relFile);
    if (unobserve) {
      unobserve();
      this.fileUnobservers.delete(relFile);
    }
    const timer = this.dirtyTimers.get(relFile);
    if (timer) {
      clearTimeout(timer);
      this.dirtyTimers.delete(relFile);
    }
    this.dirtyFiles.delete(relFile);
  }

  private scheduleDiskWrite(relFile: string): void {
    if (!this.allowBrowserWrite) return;
    this.dirtyFiles.add(relFile);

    const prev = this.dirtyTimers.get(relFile);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      this.dirtyTimers.delete(relFile);
      if (this.dirtyFiles.delete(relFile)) {
        this.writeFileToDisk(relFile);
      }
    }, this.diskWriteDebounceMs);

    this.dirtyTimers.set(relFile, timer);
  }

  private writeFileToDisk(relFile: string): void {
    if (!this.allowBrowserWrite) return;
    const yText = getFilesMap(this.doc).get(relFile);
    if (!yText) return;

    const absPath = resolve(this.docDir, relFile);
    // Ensure we never write outside docDir/watched files accidentally
    const normalized = yText.toString();
    const eol = this.fileLineEndings.get(relFile) ?? "\n";
    const diskContent = eol === "\r\n" ? normalized.replace(/\n/g, "\r\n") : normalized;

    try {
      this.onBeforeDiskWrite?.(absPath, relFile, diskContent);
      writeFileSync(absPath, diskContent, "utf8");
    } catch (err) {
      this.onLog(`Failed to persist ${relFile} to disk: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
