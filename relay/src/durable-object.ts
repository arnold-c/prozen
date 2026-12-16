import {
  defaultBranchForCapabilities,
  isBranchAllowedForCapabilities,
  normalizePageRoute,
} from "@prozen/shared";
import type { CfDurableObjectState, CfR2Bucket, CfWebSocket, CfWebSocketPair, ProzenWorkerEnv } from "./cf-types.ts";
import { type AuthenticatedActor, type RelayAuthConfig, authenticateSessionRequest } from "./auth.ts";
import {
  type RelayClientAssets,
  type RelayPeerPresenceState,
  type RelayWsPeer,
  RelaySessionController,
} from "./session-controller.ts";
import { RelaySessionStore } from "./session-store.ts";
import type {
  RelayAssetStore,
  RelaySqlStorage,
  SqlParam,
  StoredAsset,
  StoredAssetStream,
} from "./storage.ts";

const AUTO_CHECKPOINT_DELAY_MS = 45_000;

function buildWorkerAuthConfig(env: ProzenWorkerEnv): RelayAuthConfig {
  return {
    hostSecret: env.PROZEN_HOST_SECRET,
    hostEmail: env.PROZEN_HOST_EMAIL,
    cfAccess:
      env.CF_ACCESS_TEAM_DOMAIN && env.CF_ACCESS_AUD
        ? { teamDomain: env.CF_ACCESS_TEAM_DOMAIN, aud: env.CF_ACCESS_AUD }
        : undefined,
    oidc:
      env.PROZEN_OIDC_ISSUER && env.PROZEN_OIDC_JWKS_URI && env.PROZEN_OIDC_AUD
        ? {
            issuer: env.PROZEN_OIDC_ISSUER,
            jwksUri: env.PROZEN_OIDC_JWKS_URI,
            audience: env.PROZEN_OIDC_AUD,
          }
        : undefined,
  };
}

class CfSqlAdapter implements RelaySqlStorage {
  constructor(private readonly state: CfDurableObjectState) {}

  exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...params: SqlParam[]
  ): T[] {
    return this.state.storage.sql.exec<T>(query, ...params).toArray();
  }
}

export class CfR2AssetStore implements RelayAssetStore {
  constructor(private readonly bucket: CfR2Bucket) {}

  async has(key: string): Promise<boolean> {
    const head = await this.bucket.head(key);
    return head !== null;
  }

  async get(key: string): Promise<StoredAsset | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    const buf = await obj.arrayBuffer();
    return {
      body: new Uint8Array(buf),
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
    };
  }

  async getStream(key: string): Promise<StoredAssetStream | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    return {
      body: obj.body,
      contentType: obj.httpMetadata?.contentType ?? "application/octet-stream",
      size: obj.size,
    };
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.bucket.put(key, body, { httpMetadata: { contentType } });
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>, contentType: string): Promise<void> {
    await this.bucket.put(key, body, { httpMetadata: { contentType } });
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }
}

interface WsAttachment {
  id: string;
  branchId: string;
  pageRoute?: string;
  actor: AuthenticatedActor;
  crdt: boolean;
  presence?: RelayPeerPresenceState;
}

/**
 * Cloudflare SQLite-backed Durable Object managing one published Prozen document session
 * with WebSocket Hibernation and Durable Object Alarms for automatic idle checkpoints.
 */
export class ProzenSessionDO {
  private readonly state: CfDurableObjectState;
  private readonly env: ProzenWorkerEnv;
  private readonly controller: RelaySessionController;
  private readonly peerMap = new WeakMap<WebSocket, RelayWsPeer>();

  constructor(
    state: CfDurableObjectState,
    env: ProzenWorkerEnv,
    clientAssets: RelayClientAssets,
  ) {
    this.state = state;
    this.env = env;

    const authConfig = buildWorkerAuthConfig(env);

    const sql = new CfSqlAdapter(state);
    const assets = new CfR2AssetStore(env.ASSETS_BUCKET);

    let ctrlRef!: RelaySessionController;
    const store = new RelaySessionStore(sql, {
      onBroadcastBinary: (branchId, frame, exclude) => {
        ctrlRef.broadcastBinary(branchId, frame, exclude);
      },
      onBranchDirty: () => {
        void this.scheduleAutoCheckpointAlarm();
      },
    });

    ctrlRef = new RelaySessionController({
      store,
      assets,
      clientAssets,
      auth: authConfig,
      onScheduleAutoCheckpoint: () => {
        void this.scheduleAutoCheckpointAlarm();
      },
    });
    this.controller = ctrlRef;

    // Re-register any hibernated WebSockets after Durable Object wake-up
    for (const ws of this.state.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att) {
        this.controller.registerWsPeer(this.wrapSocket(ws, att), true);
      }
    }
  }

  private async scheduleAutoCheckpointAlarm(): Promise<void> {
    try {
      const existing = await this.state.storage.getAlarm();
      if (existing === null) {
        await this.state.storage.setAlarm(Date.now() + AUTO_CHECKPOINT_DELAY_MS);
      }
    } catch {
      // Best-effort alarm scheduling
    }
  }

  private wrapSocket(ws: CfWebSocket, att: WsAttachment): RelayWsPeer {
    const existing = this.peerMap.get(ws);
    if (existing) return existing;

    const peer: RelayWsPeer = {
      id: att.id,
      branchId: att.branchId,
      get pageRoute() {
        return att.pageRoute;
      },
      set pageRoute(val: string | undefined) {
        att.pageRoute = val;
        ws.serializeAttachment(att);
      },
      actor: att.actor,
      get crdt() {
        return att.crdt;
      },
      set crdt(val: boolean) {
        att.crdt = val;
        ws.serializeAttachment(att);
      },
      get presence() {
        return att.presence;
      },
      set presence(val: RelayPeerPresenceState | undefined) {
        att.presence = val;
        ws.serializeAttachment(att);
      },
      sendText: (text: string) => ws.send(text),
      sendBinary: (frame: Uint8Array) => ws.send(frame),
      close: (code?: number, reason?: string) => ws.close(code, reason),
    };
    this.peerMap.set(ws, peer);
    return peer;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const pathname = decodeURIComponent(url.pathname);

    // WebSocket upgrade on `/s/:id/__prozen/ws`
    const wsMatch = pathname.match(/^\/s\/([^/]+)\/__prozen\/ws$/);
    if (wsMatch && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      if (!this.controller.store.isInitialized()) {
        return new Response("Session not found", { status: 404 });
      }
      const policy = this.controller.store.getAccessPolicy();
      if (!policy) return new Response("Session access policy missing", { status: 500 });

      const authConfig = buildWorkerAuthConfig(this.env);
      const authRes = await authenticateSessionRequest(req, policy, authConfig, url);
      if (!authRes.ok) {
        return new Response(authRes.error, { status: authRes.status });
      }

      const branchId =
        url.searchParams.get("branch") ||
        defaultBranchForCapabilities(
          authRes.actor.capabilities,
          this.controller.store.listBranches().map((b) => b.id),
        );
      if (!isBranchAllowedForCapabilities(branchId, authRes.actor.capabilities)) {
        return new Response(
          `Access to branch "${branchId}" is not permitted for your account`,
          { status: 403 },
        );
      }
      if (!this.controller.store.getBranch(branchId)) {
        return new Response(`Unknown branch: ${branchId}`, { status: 404 });
      }

      const WebSocketPairCtor = (globalThis as unknown as { WebSocketPair: new () => CfWebSocketPair })
        .WebSocketPair;
      const pair = new WebSocketPairCtor();
      const clientWs = pair[0];
      const serverWs = pair[1];

      const pageParam = url.searchParams.get("page") ?? undefined;
      const att: WsAttachment = {
        id: crypto.randomUUID(),
        branchId,
        pageRoute: pageParam ? normalizePageRoute(pageParam) : undefined,
        actor: authRes.actor,
        crdt: false,
      };
      this.state.acceptWebSocket(serverWs, [`branch:${branchId}`]);
      serverWs.serializeAttachment(att);
      this.controller.registerWsPeer(this.wrapSocket(serverWs, att));

      return new Response(null, {
        status: 101,
        webSocket: clientWs,
      } as ResponseInit & { webSocket: WebSocket });
    }

    const adminMatch = pathname.match(/^\/admin\/sessions\/([^/]+)/);
    return this.controller.handleRequest(req, adminMatch?.[1]);
  }

  webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): void {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) return;
    const peer = this.wrapSocket(ws, att);
    const payload = typeof message === "string" ? message : new Uint8Array(message);
    this.controller.handleWsMessage(peer, payload);
  }

  webSocketClose(ws: CfWebSocket): void {
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) return;
    const peer = this.wrapSocket(ws, att);
    this.controller.unregisterWsPeer(peer);
  }

  webSocketError(ws: CfWebSocket): void {
    this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    const created = this.controller.store.flushDirtyCheckpoints();
    if (created.length > 0) {
      this.controller.broadcastHistoryUpdated(created[created.length - 1]);
    }
  }
}
