import type { ServerWebSocket } from "bun";
import {
  type AuthenticatedActor,
  type RelayAuthConfig,
  authenticateSessionRequest,
  verifyHostAdminRequest,
} from "./auth.ts";
import { BunSqliteStorage } from "./bun-storage.ts";
import {
  type RelayClientAssets,
  type RelayWsPeer,
  RelaySessionController,
} from "./session-controller.ts";
import { RelaySessionStore } from "./session-store.ts";
import { MemoryAssetStore, type RelayAssetStore } from "./storage.ts";

export interface BunRelayServerOptions {
  port?: number;
  host?: string;
  auth: RelayAuthConfig;
  clientAssets: RelayClientAssets;
  assets?: RelayAssetStore;
  autoCheckpointDelayMs?: number;
}

interface BunRelayWsData {
  sessionId: string;
  branchId: string;
  actor: AuthenticatedActor;
  peer?: RelayWsPeer;
}

/**
 * Multi-session Bun HTTP + WebSocket + SSE Relay Server powered by the EXACT SAME
 * `RelaySessionController` and SQLite `RelaySessionStore` as the Cloudflare Worker
 * Durable Object — used for full end-to-end integration tests and optional self-hosting.
 */
export class BunRelayServer {
  private readonly server: ReturnType<typeof Bun.serve<BunRelayWsData>>;
  private readonly auth: RelayAuthConfig;
  private readonly clientAssets: RelayClientAssets;
  private readonly assets: RelayAssetStore;
  private readonly autoCheckpointDelayMs: number;
  private readonly sessions = new Map<
    string,
    {
      sql: BunSqliteStorage;
      controller: RelaySessionController;
      alarmTimer: ReturnType<typeof setTimeout> | null;
    }
  >();

  constructor(options: BunRelayServerOptions) {
    this.auth = options.auth;
    this.clientAssets = options.clientAssets;
    this.assets = options.assets ?? new MemoryAssetStore();
    this.autoCheckpointDelayMs = options.autoCheckpointDelayMs ?? 45_000;

    const self = this;
    this.server = Bun.serve<BunRelayWsData>({
      hostname: options.host ?? "127.0.0.1",
      port: options.port ?? 0,
      fetch(req, server) {
        return self.handleHttp(req, server);
      },
      websocket: {
        open(ws) {
          const entry = self.sessions.get(ws.data.sessionId);
          if (!entry) {
            ws.close(4004, "Session not found");
            return;
          }
          const peer: RelayWsPeer = {
            id: crypto.randomUUID(),
            branchId: ws.data.branchId,
            actor: ws.data.actor,
            crdt: false,
            sendText: (t) => ws.send(t),
            sendBinary: (f) => ws.send(f),
            close: (code, reason) => ws.close(code, reason),
          };
          ws.data.peer = peer;
          entry.controller.registerWsPeer(peer);
        },
        message(ws, raw) {
          const entry = self.sessions.get(ws.data.sessionId);
          const peer = ws.data.peer;
          if (!entry || !peer) return;
          const payload =
            typeof raw === "string"
              ? raw
              : raw instanceof Uint8Array
                ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
                : new Uint8Array(raw);
          entry.controller.handleWsMessage(peer, payload);
        },
        close(ws) {
          const entry = self.sessions.get(ws.data.sessionId);
          const peer = ws.data.peer;
          if (entry && peer) {
            entry.controller.unregisterWsPeer(peer);
          }
        },
      },
    });
  }

  public get port(): number {
    return this.server.port ?? 0;
  }

  public get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  public getSessionStore(sessionId: string): RelaySessionStore | null {
    return this.sessions.get(sessionId)?.controller.store ?? null;
  }

  private getOrCreateSession(sessionId: string) {
    let entry = this.sessions.get(sessionId);
    if (entry) return entry;

    const sql = new BunSqliteStorage(":memory:");
    let ctrlRef!: RelaySessionController;

    const scheduleCheckpoint = () => {
      const cur = this.sessions.get(sessionId);
      if (!cur || cur.alarmTimer) return;
      cur.alarmTimer = setTimeout(() => {
        cur.alarmTimer = null;
        const created = cur.controller.store.flushDirtyCheckpoints();
        if (created.length > 0) {
          cur.controller.broadcastJson({
            type: "history_updated",
            branches: cur.controller.store.listBranches(),
            latestRevision: created[created.length - 1],
          });
        }
      }, this.autoCheckpointDelayMs);
    };

    const store = new RelaySessionStore(sql, {
      onBroadcastBinary: (branchId, frame, exclude) => {
        ctrlRef.broadcastBinary(branchId, frame, exclude);
      },
      onBranchDirty: scheduleCheckpoint,
    });

    ctrlRef = new RelaySessionController({
      store,
      assets: this.assets,
      clientAssets: this.clientAssets,
      auth: this.auth,
      onScheduleAutoCheckpoint: scheduleCheckpoint,
    });

    entry = { sql, controller: ctrlRef, alarmTimer: null };
    this.sessions.set(sessionId, entry);
    return entry;
  }

  private async handleHttp(
    req: Request,
    server: ReturnType<typeof Bun.serve<BunRelayWsData>>,
  ): Promise<Response | undefined> {
    const url = new URL(req.url);
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === "/health") {
      return Response.json({ status: "ok", mode: "prozen-relay-bun" });
    }

    // Content-addressed asset upload/check (`/admin/assets/:sha256`)
    const assetMatch = pathname.match(/^\/admin\/assets\/([a-f0-9]{64})$/i);
    if (assetMatch) {
      const admin = verifyHostAdminRequest(req, this.auth);
      if (!admin.ok) return Response.json({ error: admin.error }, { status: admin.status });

      const key = `blob/${assetMatch[1]!.toLowerCase()}`;
      if (req.method === "HEAD") {
        return new Response(null, { status: (await this.assets.has(key)) ? 200 : 404 });
      }
      if (req.method === "PUT") {
        const contentType = req.headers.get("content-type") || "application/octet-stream";
        if (req.body && this.assets.putStream) {
          await this.assets.putStream(key, req.body, contentType);
        } else {
          const bytes = new Uint8Array(await req.arrayBuffer());
          await this.assets.put(key, bytes, contentType);
        }
        return Response.json({ ok: true, key }, { status: 201 });
      }
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    // Admin session endpoints (`/admin/sessions/:id/...`)
    const adminSessionMatch = pathname.match(/^\/admin\/sessions\/([^/]+)/);
    if (adminSessionMatch) {
      const sessionId = adminSessionMatch[1]!;
      if (pathname.endsWith("/publish") && req.method === "POST") {
        const entry = this.getOrCreateSession(sessionId);
        return entry.controller.handleRequest(req, sessionId);
      }
      const entry = this.sessions.get(sessionId);
      if (!entry) {
        const admin = verifyHostAdminRequest(req, this.auth);
        if (!admin.ok) return Response.json({ error: admin.error }, { status: admin.status });
        return Response.json({ error: "Session not found" }, { status: 404 });
      }
      return entry.controller.handleRequest(req, sessionId);
    }

    // WebSocket upgrade on `/s/:id/__prozen/ws`
    const wsMatch = pathname.match(/^\/s\/([^/]+)\/__prozen\/ws$/);
    if (wsMatch) {
      const sessionId = wsMatch[1]!;
      const entry = this.sessions.get(sessionId);
      if (!entry || !entry.controller.store.isInitialized()) {
        return new Response("Session not found", { status: 404 });
      }
      const policy = entry.controller.store.getAccessPolicy();
      if (!policy) return new Response("Session access policy missing", { status: 500 });

      const authRes = await authenticateSessionRequest(req, policy, this.auth, url);
      if (!authRes.ok) {
        return new Response(authRes.error, { status: authRes.status });
      }
      const branchId = url.searchParams.get("branch") || "main";
      if (!entry.controller.store.getBranch(branchId)) {
        return new Response(`Unknown branch: ${branchId}`, { status: 404 });
      }

      const upgraded = server.upgrade(req, {
        data: { sessionId, branchId, actor: authRes.actor },
      });
      if (upgraded) return undefined;
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    // Collaborator session HTTP & SSE routes (`/s/:id/...`)
    const sessionMatch = pathname.match(/^\/s\/([^/]+)/);
    if (sessionMatch) {
      const sessionId = sessionMatch[1]!;
      const entry = this.sessions.get(sessionId);
      if (!entry) return Response.json({ error: "Session not found" }, { status: 404 });
      if (pathname.endsWith("/__prozen/events")) {
        server.timeout(req, 0);
      }
      return entry.controller.handleRequest(req, sessionId);
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  }

  public close(): void {
    for (const entry of this.sessions.values()) {
      if (entry.alarmTimer) clearTimeout(entry.alarmTimer);
      entry.controller.store.close();
      entry.sql.close();
    }
    this.sessions.clear();
    this.server.stop(true);
  }
}
