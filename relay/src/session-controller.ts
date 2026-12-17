import {
  type ClientToServerMessage,
  type PreviewManifest,
  type RelayBranchPeerPresence,
  type RelayRevisionSummary,
  type ServerToClientMessage,
  type SessionCapabilities,
  Y,
  defaultBranchForCapabilities,
  encodeSyncUpdateFrame,
  isBranchAllowedForCapabilities,
  normalizePageRoute,
  shortHash,
} from "@prozen/shared";
import {
  type AuthenticatedActor,
  type RelayAuthConfig,
  type SessionAccessPolicy,
  authenticateSessionRequest,
  capabilitiesForRelayRole,
  resolveEmailRole,
  verifyHostAdminRequest,
} from "./auth.ts";
import { buildSessionTokenCookie, injectRelayClientRuntime } from "./html-inject.ts";
import {
  type AssetReference,
  type PublishInitialInput,
  type PublishUpdateInput,
  type RelayPageRecord,
  RelaySessionStore,
  resolvePass1Page,
} from "./session-store.ts";
import type { RelayAssetStore } from "./storage.ts";

export interface RelayClientAssets {
  clientJs: string;
  clientCss: string;
  katexCss: string;
  getKatexFont: (fontFile: string) => Uint8Array<ArrayBuffer> | null;
}

export interface RelayPeerPresenceState {
  displayName?: string;
  color?: string;
  page?: string;
  editing?: {
    file: string;
    startLine: number;
    endLine: number;
    page?: string;
  } | null;
}

export interface RelayWsPeer {
  id: string;
  branchId: string;
  pageRoute?: string;
  actor: AuthenticatedActor;
  crdt: boolean;
  /** Optional persisted presence snapshot (survives Cloudflare Durable Object hibernation) */
  presence?: RelayPeerPresenceState;
  sendText: (text: string) => void;
  sendBinary: (frame: Uint8Array) => void;
  close: (code?: number, reason?: string) => void;
}

interface RelaySsePeer {
  id: number;
  branchId: string;
  pageRoute?: string;
  actor: AuthenticatedActor;
  sendEvent: (event: string, data: string) => void;
  close: () => void;
}

export interface SessionControllerOptions {
  store: RelaySessionStore;
  assets: RelayAssetStore;
  clientAssets: RelayClientAssets;
  auth: RelayAuthConfig;
  onScheduleAutoCheckpoint?: () => void;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function fontMime(name: string): string {
  if (name.endsWith(".woff2")) return "font/woff2";
  if (name.endsWith(".woff")) return "font/woff";
  if (name.endsWith(".ttf")) return "font/ttf";
  return "application/octet-stream";
}

function resolveAuthorLabel(req: Request, actor: AuthenticatedActor): string {
  // Cryptographically verified OAuth/Access/OIDC email ALWAYS wins and cannot be spoofed
  if (actor.email) return actor.email;
  const rawHeader = req.headers.get("x-prozen-user-name")?.trim();
  if (rawHeader && rawHeader !== "You" && rawHeader !== "Collaborator") {
    return rawHeader.slice(0, 48);
  }
  return actor.name;
}

function matchesIfNoneMatch(headerVal: string | null, expectedEtag: string): boolean {
  if (!headerVal) return false;
  const trimmed = headerVal.trim();
  if (trimmed === "*") return true;
  const stripWeak = (tag: string) => tag.trim().replace(/^W\//i, "");
  const expectedNorm = stripWeak(expectedEtag);
  for (const part of trimmed.split(",")) {
    if (stripWeak(part) === expectedNorm) return true;
  }
  return false;
}

/**
 * Runtime-agnostic controller handling all HTTP, SSE, and WebSocket operations for a
 * single published Prozen session (used identically by Cloudflare Durable Object and Bun relay).
 */
export class RelaySessionController {
  public readonly store: RelaySessionStore;
  private readonly assets: RelayAssetStore;
  private readonly clientAssets: RelayClientAssets;
  private readonly clientAssetVersion: string;
  private readonly auth: RelayAuthConfig;
  private readonly onScheduleAutoCheckpoint?: () => void;

  private readonly wsPeers = new Set<RelayWsPeer>();
  private readonly ssePeers = new Map<number, RelaySsePeer>();
  private nextSseId = 1;
  private lastPresenceSnapshot = "";

  constructor(options: SessionControllerOptions) {
    this.store = options.store;
    this.assets = options.assets;
    this.clientAssets = options.clientAssets;
    this.clientAssetVersion = shortHash(
      `${options.clientAssets.clientJs}\n${options.clientAssets.clientCss}`,
    );
    this.auth = options.auth;
    this.onScheduleAutoCheckpoint = options.onScheduleAutoCheckpoint;
  }

  public broadcastBinary(branchId: string, frame: Uint8Array, exclude?: unknown): void {
    for (const peer of this.wsPeers) {
      if (peer.branchId === branchId && peer.crdt && peer !== exclude) {
        try {
          peer.sendBinary(frame);
        } catch {
          // Ignore broken peer
        }
      }
    }
    if (this.ssePeers.size > 0) {
      const b64 = bytesToBase64(frame);
      for (const peer of this.ssePeers.values()) {
        if (peer.branchId === branchId && peer !== exclude) {
          peer.sendEvent("bin", b64);
        }
      }
    }
  }

  public broadcastJson(msg: ServerToClientMessage, branchId?: string): void {
    const payload = JSON.stringify(msg);
    for (const peer of this.wsPeers) {
      if (!branchId || peer.branchId === branchId) {
        try {
          peer.sendText(payload);
        } catch {
          // Ignore broken peer
        }
      }
    }
    for (const peer of this.ssePeers.values()) {
      if (!branchId || peer.branchId === branchId) {
        peer.sendEvent("json", payload);
      }
    }
  }

  /**
   * Build live cross-branch collaborator presence across every connected WebSocket
   * and SSE peer on all branches of this session.
   */
  public getActiveBranchPresence(): RelayBranchPeerPresence[] {
    const palette = ["#2563eb", "#10b981", "#8b5cf6", "#f59e0b", "#ec4899", "#0891b2"];
    const colorForId = (seed: string) => {
      let h = 0;
      for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
      return palette[h % palette.length]!;
    };

    const peers: RelayBranchPeerPresence[] = [];

    const addPeer = (
      id: string,
      branchId: string,
      actor: AuthenticatedActor,
      sender: unknown,
      fallbackPresence?: RelayPeerPresenceState,
    ) => {
      const aw = this.store.getPeerAwarenessState(branchId, sender);
      const rawAwName = aw?.user?.name?.trim() || fallbackPresence?.displayName?.trim();
      const usableAwName =
        rawAwName && rawAwName !== "You" && rawAwName !== "Collaborator" ? rawAwName : undefined;
      const savedLabel = actor.email ? this.store.getDisplayName(actor.email) : undefined;
      const name = usableAwName || savedLabel || actor.name;
      const email = actor.email;
      const color = aw?.user?.color || fallbackPresence?.color || colorForId(email || id);
      const awEditing =
        aw?.editing && typeof aw.editing.file === "string"
          ? {
              file: aw.editing.file,
              startLine: aw.editing.startLine,
              endLine: aw.editing.endLine,
            }
          : aw
            ? undefined
            : fallbackPresence?.editing ?? undefined;
      peers.push({
        id,
        branchId,
        name,
        email,
        color,
        role: actor.role,
        editing: awEditing,
      });
    };

    for (const peer of this.wsPeers) {
      addPeer(peer.id, peer.branchId, peer.actor, peer, peer.presence);
    }
    for (const peer of this.ssePeers.values()) {
      addPeer(`sse:${peer.id}`, peer.branchId, peer.actor, peer);
    }

    // Disambiguate multiple unnamed anonymous token peers (e.g. "Collaborator #1", "Collaborator #2")
    const genericCounts = new Map<string, number>();
    for (const p of peers) {
      if (!p.email && (p.name === "Collaborator" || p.name === "Viewer")) {
        genericCounts.set(p.name, (genericCounts.get(p.name) ?? 0) + 1);
      }
    }
    const genericIdx = new Map<string, number>();
    for (const p of peers) {
      if (!p.email && (genericCounts.get(p.name) ?? 0) > 1) {
        const n = (genericIdx.get(p.name) ?? 0) + 1;
        genericIdx.set(p.name, n);
        p.name = `${p.name} #${n}`;
      }
    }

    return peers;
  }

  public getActiveBranchPresenceForCapabilities(
    capabilities: SessionCapabilities,
  ): RelayBranchPeerPresence[] {
    return this.getActiveBranchPresence().filter((p) =>
      isBranchAllowedForCapabilities(p.branchId, capabilities),
    );
  }

  public broadcastBranchPresence(): void {
    const activePeers = this.getActiveBranchPresence();
    const snap = JSON.stringify(activePeers);
    if (snap === this.lastPresenceSnapshot) return;
    this.lastPresenceSnapshot = snap;
    for (const peer of this.wsPeers) {
      const visible = activePeers.filter((p) =>
        isBranchAllowedForCapabilities(p.branchId, peer.actor.capabilities),
      );
      try {
        peer.sendText(
          JSON.stringify({ type: "branch_presence", activePeers: visible } satisfies ServerToClientMessage),
        );
      } catch {
        // Ignore broken peer
      }
    }
    for (const peer of this.ssePeers.values()) {
      const visible = activePeers.filter((p) =>
        isBranchAllowedForCapabilities(p.branchId, peer.actor.capabilities),
      );
      peer.sendEvent(
        "json",
        JSON.stringify({ type: "branch_presence", activePeers: visible } satisfies ServerToClientMessage),
      );
    }
  }

  public broadcastHistoryUpdated(latestRevision?: RelayRevisionSummary): void {
    const allBranches = this.store.listBranches();
    const buildPayload = (capabilities: SessionCapabilities): string | null => {
      if (capabilities.canViewHistory === false) return null;
      const visibleBranches = allBranches.filter((b) =>
        isBranchAllowedForCapabilities(b.id, capabilities),
      );
      const visibleLatest =
        latestRevision && isBranchAllowedForCapabilities(latestRevision.branchId, capabilities)
          ? latestRevision
          : undefined;
      return JSON.stringify({
        type: "history_updated",
        branches: visibleBranches,
        ...(visibleLatest ? { latestRevision: visibleLatest } : {}),
      } satisfies ServerToClientMessage);
    };

    for (const peer of this.wsPeers) {
      const payload = buildPayload(peer.actor.capabilities);
      if (!payload) continue;
      try {
        peer.sendText(payload);
      } catch {
        // Ignore broken peer
      }
    }
    for (const peer of this.ssePeers.values()) {
      const payload = buildPayload(peer.actor.capabilities);
      if (!payload) continue;
      peer.sendEvent("json", payload);
    }
  }

  private disconnectPeersAffectedByPolicyUpdate(updated: SessionAccessPolicy): void {
    const isPeerAffected = (actor: AuthenticatedActor, branchId: string): boolean => {
      if (actor.role === "host") return false;
      if (updated.revoked) return true;
      if (actor.email) {
        const nextRole = resolveEmailRole(actor.email, updated, this.auth.hostEmail);
        if (!nextRole || nextRole !== actor.role) return true;
        const nextCaps = capabilitiesForRelayRole(nextRole, updated, actor.email);
        if (!isBranchAllowedForCapabilities(branchId, nextCaps)) return true;
        return JSON.stringify(actor.capabilities) !== JSON.stringify(nextCaps);
      }
      const nextCaps = capabilitiesForRelayRole(actor.role, updated);
      if (!isBranchAllowedForCapabilities(branchId, nextCaps)) return true;
      return JSON.stringify(actor.capabilities) !== JSON.stringify(nextCaps);
    };

    for (const peer of Array.from(this.wsPeers)) {
      if (isPeerAffected(peer.actor, peer.branchId)) {
        peer.close(4001, "Access policy updated");
      }
    }
    for (const peer of Array.from(this.ssePeers.values())) {
      if (isPeerAffected(peer.actor, peer.branchId)) {
        peer.close();
      }
    }
  }

  private buildConnectedMessage(
    branchId: string,
    actor: AuthenticatedActor,
    pageRoute?: string,
  ): ServerToClientMessage {
    const branch = this.store.getBranch(branchId) ?? this.store.getBranch("main");
    if (!branch) {
      throw new Error("Session has no active branch");
    }
    const pass1 = this.store.getPass1Version(branch.pass1VersionId);
    if (!pass1) {
      throw new Error(`Missing Pass-1 version: ${branch.pass1VersionId}`);
    }
    const resolvedPage = resolvePass1Page(pass1, pageRoute);
    const effectiveManifest = resolvedPage ? resolvedPage.manifest : pass1.manifest;
    const visibleBranches = this.store
      .listBranches()
      .filter((b) => isBranchAllowedForCapabilities(b.id, actor.capabilities));
    return {
      type: "connected",
      manifest: effectiveManifest,
      syncing: false,
      rendering: false,
      editors: [],
      browserEdit: actor.capabilities.canEdit,
      crdt: true,
      staleFiles: this.store.getStaleFilesForBranch(branch.id),
      mode: "relay",
      role: actor.role,
      user: {
        name: (actor.email ? this.store.getDisplayName(actor.email) : undefined) || actor.name,
        email: actor.email,
      },
      sessionId: this.store.getSessionId(),
      branchId: branch.id,
      branches: visibleBranches,
      activePeers: this.getActiveBranchPresenceForCapabilities(actor.capabilities),
      capabilities: actor.capabilities,
    };
  }

  // --- WebSocket Lifecycle (shared between Cloudflare Hibernation API and Bun WebSockets) ---

  public registerWsPeer(peer: RelayWsPeer, silent = false): void {
    this.wsPeers.add(peer);
    if (!silent) {
      this.broadcastBranchPresence();
    }
  }

  public unregisterWsPeer(peer: RelayWsPeer): void {
    this.wsPeers.delete(peer);
    this.store.handleClientDisconnect(peer.branchId, peer);
    this.broadcastBranchPresence();
  }

  public handleWsMessage(peer: RelayWsPeer, raw: string | Uint8Array): void {
    if (typeof raw !== "string") {
      const res = this.store.applyClientBinary(
        peer.branchId,
        peer,
        peer.actor,
        raw,
        (frame) => peer.sendBinary(frame),
      );
      if (res.mutatedAwareness) {
        const aw = this.store.getPeerAwarenessState(peer.branchId, peer);
        if (aw) {
          const awDisplayName = aw.user?.name?.trim() || undefined;
          if (
            peer.actor.email &&
            awDisplayName &&
            awDisplayName !== "You" &&
            awDisplayName !== "Collaborator" &&
            awDisplayName !== peer.actor.name &&
            awDisplayName !== this.store.getDisplayName(peer.actor.email)
          ) {
            this.store.setDisplayName(peer.actor.email, awDisplayName);
          }
          peer.presence = {
            displayName: awDisplayName,
            color: aw.user?.color || undefined,
            page: aw.editing?.page ?? aw.page ?? peer.pageRoute,
            editing:
              aw.editing && typeof aw.editing.file === "string"
                ? {
                    file: aw.editing.file,
                    startLine: aw.editing.startLine,
                    endLine: aw.editing.endLine,
                    page: aw.editing.page ?? peer.pageRoute,
                  }
                : null,
          };
        }
        this.broadcastBranchPresence();
      }
      if (!res.ok && res.rejected) {
        peer.sendText(
          JSON.stringify({
            type: "prose_rejected",
            file: res.rejected.file,
            reason: res.rejected.reason,
          } satisfies ServerToClientMessage),
        );
        // Push authoritative state back so the client reconciles away any rejected local mutation
        const rt = this.store.getOrLoadBranchRuntime(peer.branchId);
        peer.sendBinary(encodeSyncUpdateFrame(Y.encodeStateAsUpdate(rt.doc)));
      }
      return;
    }

    let msg: ClientToServerMessage;
    try {
      msg = JSON.parse(raw) as ClientToServerMessage;
    } catch {
      return;
    }

    if (msg.type === "hello") {
      peer.crdt = Boolean(msg.crdt);
      if (msg.page) {
        peer.pageRoute = normalizePageRoute(msg.page);
      }
      const connected = this.buildConnectedMessage(peer.branchId, peer.actor, peer.pageRoute);
      peer.sendText(JSON.stringify(connected));
      if (peer.crdt) {
        this.store.handleClientConnect(peer.branchId, peer, (frame) => peer.sendBinary(frame));
      }
      return;
    }

    // Explicitly block resync_request & render_request on the remote relay!
    if (msg.type === "resync_request" || msg.type === "render_request") {
      peer.sendText(
        JSON.stringify({
          type: msg.type === "render_request" ? "render_error" : "sync_error",
          message: "Rendering is disabled on the remote relay and can only be run by the host.",
        } satisfies ServerToClientMessage),
      );
    }
  }

  // --- HTTP Routing (Admin + Collaborator Routes) ---

  public async handleRequest(req: Request, sessionIdFromPath?: string): Promise<Response> {
    const url = new URL(req.url);
    const pathname = decodeURIComponent(url.pathname);

    // 1. Host Admin endpoints (`/admin/sessions/:id/...`)
    if (pathname.startsWith("/admin/")) {
      return this.handleAdminRequest(req, url, pathname, sessionIdFromPath);
    }

    // 2. Collaborator session endpoints (`/s/:id` or `/s/:id/...`)
    const sessionMatch = pathname.match(/^\/s\/([^/]+)(\/.*)?$/);
    if (!sessionMatch) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    const sessionId = sessionMatch[1]!;
    const subPath = sessionMatch[2] || "/";
    const basePath = `/s/${encodeURIComponent(sessionId)}`;

    if (!this.store.isInitialized()) {
      return jsonResponse({ error: "Session not found" }, 404);
    }

    const policy = this.store.getAccessPolicy();
    if (!policy) {
      return jsonResponse({ error: "Session access policy missing" }, 500);
    }

    // Public bundled client assets under `/s/:id/__prozen/...` still check auth so unauthenticated
    // callers get 401/403 uniformly on session paths.
    const authRes = await authenticateSessionRequest(req, policy, this.auth, url);
    if (!authRes.ok) {
      return jsonResponse({ error: authRes.error }, authRes.status);
    }
    const actor = authRes.actor;

    // If `?token=...` was supplied in the URL on a GET HTML/page load, set HttpOnly cookie & redirect to clean URL
    const queryToken = url.searchParams.get("token");
    const isInternalSubPath =
      subPath.startsWith("/__prozen/") || subPath.startsWith("/assets/");
    if (req.method === "GET" && !isInternalSubPath && queryToken) {
      const cleanUrl = new URL(url.toString());
      cleanUrl.searchParams.delete("token");
      const cookie = buildSessionTokenCookie(queryToken, basePath, url.protocol === "https:");
      return new Response(null, {
        status: 302,
        headers: {
          Location: cleanUrl.pathname + cleanUrl.search,
          "Set-Cookie": cookie,
          "Cache-Control": "no-store",
        },
      });
    }

    // Bundled Prozen runtime client assets
    if (subPath === "/__prozen/client.js") {
      return new Response(this.clientAssets.clientJs, {
        headers: {
          "Content-Type": "application/javascript; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    if (subPath === "/__prozen/client.css") {
      return new Response(this.clientAssets.clientCss, {
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    if (subPath === "/__prozen/katex/katex.min.css") {
      return new Response(this.clientAssets.katexCss, {
        headers: {
          "Content-Type": "text/css; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      });
    }
    if (subPath.startsWith("/__prozen/katex/fonts/")) {
      const fontName = subPath.slice("/__prozen/katex/fonts/".length);
      if (!fontName || fontName.includes("/") || fontName.includes("..")) {
        return new Response("Not found", { status: 404 });
      }
      const font = this.clientAssets.getKatexFont(fontName);
      if (!font) return new Response("Not found", { status: 404 });
      return new Response(font, {
        headers: {
          "Content-Type": fontMime(fontName),
          "Cache-Control": "public, max-age=86400",
        },
      });
    }

    // SSE stream (`GET /s/:id/__prozen/events?branch=...`)
    if (subPath === "/__prozen/events" && req.method === "GET") {
      const requestedBranch =
        url.searchParams.get("branch") ||
        defaultBranchForCapabilities(
          actor.capabilities,
          this.store.listBranches().map((b) => b.id),
        );
      if (!isBranchAllowedForCapabilities(requestedBranch, actor.capabilities)) {
        return jsonResponse(
          { error: `Access to branch "${requestedBranch}" is not permitted for your account` },
          403,
        );
      }
      const branch = this.store.getBranch(requestedBranch);
      if (!branch) return jsonResponse({ error: `Unknown branch: ${requestedBranch}` }, 404);
      const pageParam = url.searchParams.get("page") ?? undefined;
      return this.handleSseConnect(
        req,
        branch.id,
        actor,
        pageParam ? normalizePageRoute(pageParam) : undefined,
      );
    }

    // SSE companion POST (`POST /s/:id/__prozen/sync?branch=...&clientId=...`)
    if (subPath === "/__prozen/sync" && req.method === "POST") {
      const idParam = url.searchParams.get("clientId");
      const peerId = idParam ? Number(idParam) : NaN;
      const peer = Number.isFinite(peerId) ? this.ssePeers.get(peerId) : undefined;
      if (!peer) return jsonResponse({ error: "Unknown SSE client" }, 410);

      const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("application/json")) {
        // Explicitly disallow remote resync/render commands
        return jsonResponse(
          { error: "Render and resync commands are disabled on the remote relay" },
          403,
        );
      }

      const buf = new Uint8Array(await req.arrayBuffer());
      const res = this.store.applyClientBinary(peer.branchId, peer, peer.actor, buf, (frame) => {
        peer.sendEvent("bin", bytesToBase64(frame));
      });
      if (res.mutatedAwareness) {
        if (peer.actor.email) {
          const awName = this.store.getPeerAwarenessState(peer.branchId, peer)?.user?.name?.trim();
          if (
            awName &&
            awName !== "You" &&
            awName !== "Collaborator" &&
            awName !== peer.actor.name &&
            awName !== this.store.getDisplayName(peer.actor.email)
          ) {
            this.store.setDisplayName(peer.actor.email, awName);
          }
        }
        this.broadcastBranchPresence();
      }
      if (!res.ok && res.rejected) {
        peer.sendEvent(
          "json",
          JSON.stringify({
            type: "prose_rejected",
            file: res.rejected.file,
            reason: res.rejected.reason,
          } satisfies ServerToClientMessage),
        );
        const rt = this.store.getOrLoadBranchRuntime(peer.branchId);
        peer.sendEvent("bin", bytesToBase64(encodeSyncUpdateFrame(Y.encodeStateAsUpdate(rt.doc))));
        return jsonResponse({ error: res.rejected.reason, file: res.rejected.file }, 422);
      }
      return new Response(null, { status: 204 });
    }

    // Cosmetic display-name label update (`POST /s/:id/__prozen/profile`)
    // Strictly a display label for the authenticated user's own email; never affects access policy.
    if (subPath === "/__prozen/profile" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { displayName?: string };
      const rawName = typeof body.displayName === "string" ? body.displayName.trim().slice(0, 48) : "";
      if (actor.email) {
        const displayNames = this.store.setDisplayName(actor.email, rawName || null);
        for (const p of this.wsPeers) {
          if (p.actor.email === actor.email) {
            p.presence = {
              ...(p.presence ?? {}),
              displayName: rawName || undefined,
            };
          }
        }
        this.broadcastBranchPresence();
        return jsonResponse({
          ok: true,
          email: actor.email,
          displayName: this.store.getDisplayName(actor.email) ?? actor.name,
          displayNames,
        });
      }
      return jsonResponse({
        ok: true,
        displayName: rawName || actor.name,
      });
    }

    // History tree (`GET /s/:id/__prozen/history`)
    if (subPath === "/__prozen/history" && req.method === "GET") {
      if (actor.capabilities.canViewHistory === false) {
        return jsonResponse(
          { error: "History viewing is disabled for your account on this session" },
          403,
        );
      }
      return jsonResponse({
        ...this.store.getHistoryTreeForCapabilities(actor.capabilities),
        activePeers: this.getActiveBranchPresenceForCapabilities(actor.capabilities),
      });
    }

    // Revision detail + unified diffs (`GET /s/:id/__prozen/revisions/:revId`)
    const revMatch = subPath.match(/^\/__prozen\/revisions\/([^/]+)$/);
    if (revMatch && req.method === "GET") {
      if (actor.capabilities.canViewHistory === false) {
        return jsonResponse(
          { error: "History viewing is disabled for your account on this session" },
          403,
        );
      }
      const revId = revMatch[1]!;
      if (revId === "@working") {
        const targetBranch =
          url.searchParams.get("branch") ||
          defaultBranchForCapabilities(
            actor.capabilities,
            this.store.listBranches().map((b) => b.id),
          );
        if (!isBranchAllowedForCapabilities(targetBranch, actor.capabilities)) {
          return jsonResponse(
            { error: `Access to branch "${targetBranch}" is not permitted for your account` },
            403,
          );
        }
        const detail = this.store.getWorkingCopyDetail(targetBranch);
        if (!detail) return jsonResponse({ error: `Unknown branch: ${targetBranch}` }, 404);
        return jsonResponse(detail);
      }
      const compare = url.searchParams.get("compare") || undefined;
      if (!this.store.isRevisionAllowedForCapabilities(revId, actor.capabilities)) {
        return jsonResponse(
          { error: "You do not have permission to view this revision" },
          403,
        );
      }
      if (compare && !this.store.isRevisionAllowedForCapabilities(compare, actor.capabilities)) {
        return jsonResponse(
          { error: "You do not have permission to compare against this revision" },
          403,
        );
      }
      const detail = this.store.getRevisionDetail(revId, compare);
      if (!detail) return jsonResponse({ error: "Revision not found" }, 404);
      return jsonResponse(detail);
    }

    // Save named checkpoint (`POST /s/:id/__prozen/checkpoints`)
    if (subPath === "/__prozen/checkpoints" && req.method === "POST") {
      if (!actor.capabilities.canCheckpoint) {
        return jsonResponse({ error: "Role cannot create checkpoints" }, 403);
      }
      const body = (await req.json().catch(() => ({}))) as {
        branchId?: string;
        message?: string;
        force?: boolean;
      };
      const branchId = body.branchId || url.searchParams.get("branch") || "main";
      if (!isBranchAllowedForCapabilities(branchId, actor.capabilities)) {
        return jsonResponse(
          { error: `Access to branch "${branchId}" is not permitted for your account` },
          403,
        );
      }
      try {
        const rev = this.store.createCheckpoint(branchId, {
          kind: "named",
          author: resolveAuthorLabel(req, actor),
          message: body.message,
          force: body.force !== false,
        });
        const branches = this.store
          .listBranches()
          .filter((b) => isBranchAllowedForCapabilities(b.id, actor.capabilities));
        if (rev) {
          this.broadcastHistoryUpdated(rev);
        }
        return jsonResponse({ ok: true, revision: rev, branches });
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    // Non-destructive rollback (`POST /s/:id/__prozen/rollback`)
    if (subPath === "/__prozen/rollback" && req.method === "POST") {
      if (!actor.capabilities.canRollback) {
        return jsonResponse({ error: "Role cannot roll back revisions" }, 403);
      }
      const body = (await req.json().catch(() => ({}))) as {
        branchId?: string;
        targetRevId?: string;
        message?: string;
      };
      if (!body.targetRevId) {
        return jsonResponse({ error: "Missing targetRevId" }, 400);
      }
      const branchId = body.branchId || url.searchParams.get("branch") || "main";
      if (
        !isBranchAllowedForCapabilities(branchId, actor.capabilities) ||
        !this.store.isRevisionAllowedForCapabilities(body.targetRevId, actor.capabilities)
      ) {
        return jsonResponse(
          { error: "You do not have permission to roll back on this branch or revision" },
          403,
        );
      }
      try {
        const rev = this.store.rollbackBranch(
          branchId,
          body.targetRevId,
          resolveAuthorLabel(req, actor),
          body.message,
        );
        const branches = this.store
          .listBranches()
          .filter((b) => isBranchAllowedForCapabilities(b.id, actor.capabilities));
        this.broadcastHistoryUpdated(rev);
        return jsonResponse({ ok: true, revision: rev, branches });
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    // Branch off any historical revision (`POST /s/:id/__prozen/branches`)
    if (subPath === "/__prozen/branches" && req.method === "POST") {
      if (!actor.capabilities.canBranch) {
        return jsonResponse({ error: "Role cannot create branches" }, 403);
      }
      const body = (await req.json().catch(() => ({}))) as {
        name?: string;
        fromRevId?: string;
        fromBranchId?: string;
        copyComments?: boolean;
      };
      if (!body.name?.trim()) {
        return jsonResponse({ error: "Missing branch name" }, 400);
      }
      const authorLabel = resolveAuthorLabel(req, actor);
      let fromRevId = body.fromRevId;
      if (!fromRevId) {
        const srcBranchId = body.fromBranchId || url.searchParams.get("branch") || "main";
        if (!isBranchAllowedForCapabilities(srcBranchId, actor.capabilities)) {
          return jsonResponse(
            { error: `Access to branch "${srcBranchId}" is not permitted for your account` },
            403,
          );
        }
        this.store.createCheckpoint(srcBranchId, {
          kind: "auto",
          author: authorLabel,
        });
        const srcBranch = this.store.getBranch(srcBranchId);
        if (!srcBranch) return jsonResponse({ error: `Unknown branch: ${srcBranchId}` }, 404);
        fromRevId = srcBranch.headRevisionId;
      } else if (!this.store.isRevisionAllowedForCapabilities(fromRevId, actor.capabilities)) {
        return jsonResponse(
          { error: "You do not have permission to branch from this revision" },
          403,
        );
      }
      try {
        const created = this.store.createBranch(body.name, fromRevId, authorLabel, {
          copyComments: body.copyComments !== false,
        });
        const branches = this.store
          .listBranches()
          .filter((b) => isBranchAllowedForCapabilities(b.id, actor.capabilities));
        this.broadcastHistoryUpdated(created.revision);
        return jsonResponse({ ok: true, branch: created.branch, revision: created.revision, branches }, 201);
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    }

    // Helper to serve an allowlisted static asset with ETag caching
    const serveAllowlistedAsset = async (
      assetRel: string,
      branchHint?: string,
    ): Promise<Response> => {
      const requestedBranch =
        branchHint ||
        url.searchParams.get("branch") ||
        defaultBranchForCapabilities(
          actor.capabilities,
          this.store.listBranches().map((b) => b.id),
        );
      if (!isBranchAllowedForCapabilities(requestedBranch, actor.capabilities)) {
        return jsonResponse(
          { error: `Access to branch "${requestedBranch}" is not permitted for your account` },
          403,
        );
      }
      const requestedPass1 = url.searchParams.get("p1");
      const branch = this.store.getBranch(requestedBranch);
      if (
        requestedPass1 &&
        actor.capabilities.canViewHistory === false &&
        requestedPass1 !== branch?.pass1VersionId
      ) {
        return jsonResponse(
          { error: "Historical asset versions are disabled for your account" },
          403,
        );
      }
      const versionId = requestedPass1 || branch?.pass1VersionId;
      if (!versionId) return new Response("Not found", { status: 404 });

      const pass1 = this.store.getPass1Version(versionId);
      if (!pass1) return new Response("Not found", { status: 404 });

      const ref = pass1.assets[assetRel];
      if (!ref) {
        // Strictly block any asset not in the published Pass-1 allowlist
        return new Response("Not found", { status: 404 });
      }
      const etag = `"${ref.sha256}"`;
      const cacheHeaders = {
        "Cache-Control": "private, no-cache",
        ETag: etag,
        Vary: "Cookie, Cf-Access-Jwt-Assertion",
      };
      if (matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
        return new Response(null, {
          status: 304,
          headers: cacheHeaders,
        });
      }
      if (this.assets.getStream) {
        const streamed = await this.assets.getStream(`blob/${ref.sha256}`);
        if (!streamed) return new Response("Asset missing", { status: 404 });
        const headers: Record<string, string> = {
          "Content-Type": ref.contentType || streamed.contentType,
          ...cacheHeaders,
        };
        if (typeof streamed.size === "number") {
          headers["Content-Length"] = String(streamed.size);
        }
        return new Response(streamed.body, { headers });
      }
      const stored = await this.assets.get(`blob/${ref.sha256}`);
      if (!stored) return new Response("Asset missing", { status: 404 });
      return new Response(new Uint8Array(stored.body), {
        headers: {
          "Content-Type": ref.contentType || stored.contentType,
          ...cacheHeaders,
        },
      });
    };

    // Allowlisted Pass-1 static assets (`GET /s/:id/assets/*`)
    if (subPath.startsWith("/assets/") && req.method === "GET") {
      return serveAllowlistedAsset(subPath.slice("/assets/".length));
    }

    // Session HTML document & multi-page site routes:
    // Supports `GET /s/:id`, `GET /s/:id/<route>`, `GET /s/:id/b/:branch`, and `GET /s/:id/b/:branch/<route>`
    if (req.method === "GET") {
      let branchFromPath: string | undefined;
      let pageSubPath = subPath;
      const branchPathMatch = subPath.match(/^\/b\/([^/]+)(\/.*)?$/);
      if (branchPathMatch) {
        branchFromPath = branchPathMatch[1]!;
        pageSubPath = branchPathMatch[2] || "/";
      }

      const requestedBranch =
        branchFromPath ||
        url.searchParams.get("branch") ||
        defaultBranchForCapabilities(
          actor.capabilities,
          this.store.listBranches().map((b) => b.id),
        );
      if (!isBranchAllowedForCapabilities(requestedBranch, actor.capabilities)) {
        return jsonResponse(
          { error: `Access to branch "${requestedBranch}" is not permitted for your account` },
          403,
        );
      }
      const branch = this.store.getBranch(requestedBranch);
      if (!branch) {
        return jsonResponse({ error: `Unknown branch: ${requestedBranch}` }, 404);
      }
      const pass1 = this.store.getPass1Version(branch.pass1VersionId);
      if (!pass1) {
        return jsonResponse({ error: "Pass-1 HTML version missing" }, 500);
      }

      const resolvedPage = resolvePass1Page(
        pass1,
        pageSubPath === "/" || pageSubPath === "" ? undefined : pageSubPath,
      );
      if (resolvedPage) {
        const storedHtml = await this.assets.get(resolvedPage.htmlKey);
        if (!storedHtml) {
          return jsonResponse({ error: "Pass-1 HTML blob missing" }, 500);
        }
        const rawHtml = new TextDecoder().decode(storedHtml.body);
        const injected = injectRelayClientRuntime(rawHtml, {
          basePath,
          sessionId,
          branchId: branch.id,
          allowedAssets: pass1.assets,
          pageRoute: resolvedPage.isMultiPage ? resolvedPage.route : undefined,
          knownRoutes: pass1.pages ? Object.keys(pass1.pages) : undefined,
          assetVersion: this.clientAssetVersion,
        });

        return new Response(injected, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      }

      // Allow site-relative fetches for allowlisted assets (e.g. Quarto client-side `search.json`)
      const relAssetKey = pageSubPath.replace(/^\/+/, "");
      if (relAssetKey && relAssetKey in pass1.assets) {
        return serveAllowlistedAsset(relAssetKey, branch.id);
      }
    }

    return jsonResponse({ error: "Not found" }, 404);
  }

  private handleSseConnect(
    req: Request,
    branchId: string,
    actor: AuthenticatedActor,
    pageRoute?: string,
  ): Response {
    const peerId = this.nextSseId++;
    const textEncoder = new TextEncoder();
    let closed = false;
    let peerRef: RelaySsePeer | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const cleanup = () => {
          if (closed) return;
          closed = true;
          this.ssePeers.delete(peerId);
          if (peerRef) {
            this.store.handleClientDisconnect(branchId, peerRef);
          }
          this.broadcastBranchPresence();
          try {
            controller.close();
          } catch {
            // Already closed
          }
        };

        const sendRaw = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(textEncoder.encode(chunk));
          } catch {
            cleanup();
          }
        };

        const peer: RelaySsePeer = {
          id: peerId,
          branchId,
          pageRoute,
          actor,
          sendEvent: (event, data) => sendRaw(`event: ${event}\ndata: ${data}\n\n`),
          close: cleanup,
        };
        peerRef = peer;
        this.ssePeers.set(peerId, peer);

        req.signal?.addEventListener("abort", cleanup, { once: true });

        peer.sendEvent("session", JSON.stringify({ clientId: peerId }));
        peer.sendEvent("json", JSON.stringify(this.buildConnectedMessage(branchId, actor, pageRoute)));
        this.store.handleClientConnect(branchId, peer, (frame) => {
          peer.sendEvent("bin", bytesToBase64(frame));
        });
        this.broadcastBranchPresence();
      },
      cancel: () => {
        peerRef?.close();
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  }

  private async handleAdminRequest(
    req: Request,
    url: URL,
    pathname: string,
    sessionIdFromPath?: string,
  ): Promise<Response> {
    const adminAuth = verifyHostAdminRequest(req, this.auth);
    if (!adminAuth.ok) {
      return jsonResponse({ error: adminAuth.error }, adminAuth.status);
    }
    const actor = adminAuth.actor;

    // POST /admin/sessions/:id/publish (creates initial session OR updates existing Pass-1)
    if (pathname.endsWith("/publish") && req.method === "POST") {
      const body = (await req.json()) as {
        mode?: "create" | "update";
        sessionId?: string;
        rootFile?: string;
        title?: string;
        html?: string;
        htmlSha256?: string;
        pages?: Record<
          string,
          { html?: string; htmlSha256?: string; manifest: PreviewManifest }
        >;
        defaultRoute?: string;
        assets?: Record<string, AssetReference>;
        manifest: PreviewManifest;
        files: Record<string, string>;
        accessPolicy?: SessionAccessPolicy;
        message?: string;
        branchId?: string;
        updateAllBranches?: boolean;
        overwriteProse?: boolean;
        overwriteAllBranches?: boolean;
      };

      const sessionId = body.sessionId || sessionIdFromPath || this.store.getSessionId();
      if (!sessionId) return jsonResponse({ error: "Missing sessionId" }, 400);

      if (body.mode === "create" && this.store.isInitialized()) {
        return jsonResponse(
          {
            error: `Session "${sessionId}" already exists. Run 'prozen update ${sessionId}' to refresh it, or publish with --new to create a separate session.`,
          },
          409,
        );
      }
      if (body.mode === "update" && !this.store.isInitialized()) {
        return jsonResponse(
          {
            error: `Session "${sessionId}" not found on relay. Publish it first with 'prozen publish'.`,
          },
          404,
        );
      }

      let pagesMap: Record<string, RelayPageRecord> | undefined;
      if (body.pages && Object.keys(body.pages).length > 0) {
        pagesMap = {};
        for (const [rawRoute, pageSpec] of Object.entries(body.pages)) {
          const route = normalizePageRoute(rawRoute);
          let pageHtmlKey: string;
          if (typeof pageSpec.html === "string") {
            const pageBytes = new TextEncoder().encode(pageSpec.html);
            const digest = await sha256BytesHex(pageBytes);
            pageHtmlKey = `blob/${digest}`;
            await this.assets.put(pageHtmlKey, pageBytes, "text/html; charset=utf-8");
          } else if (pageSpec.htmlSha256) {
            pageHtmlKey = `blob/${pageSpec.htmlSha256}`;
          } else {
            return jsonResponse({ error: `Missing html or htmlSha256 for page "${route}"` }, 400);
          }
          pagesMap[route] = {
            htmlKey: pageHtmlKey,
            manifest: pageSpec.manifest,
          };
        }
      }

      let htmlKey: string;
      if (typeof body.html === "string") {
        const htmlBytes = new TextEncoder().encode(body.html);
        const digest = await sha256BytesHex(htmlBytes);
        htmlKey = `blob/${digest}`;
        await this.assets.put(htmlKey, htmlBytes, "text/html; charset=utf-8");
      } else if (body.htmlSha256) {
        htmlKey = `blob/${body.htmlSha256}`;
      } else if (pagesMap) {
        const defRoute = body.defaultRoute
          ? normalizePageRoute(body.defaultRoute)
          : "index.html" in pagesMap
            ? "index.html"
            : Object.keys(pagesMap)[0]!;
        htmlKey = pagesMap[defRoute]!.htmlKey;
      } else {
        return jsonResponse({ error: "Missing html or htmlSha256" }, 400);
      }

      const assets = body.assets ?? {};

      if (!this.store.isInitialized()) {
        const initInput: PublishInitialInput = {
          sessionId,
          rootFile: body.rootFile || body.manifest.rootFile,
          title: body.title,
          htmlKey,
          assets,
          manifest: body.manifest,
          pages: pagesMap,
          defaultRoute: body.defaultRoute,
          files: body.files,
          accessPolicy: body.accessPolicy ?? {
            hostEmail: actor.email,
            editors: [],
            commenters: [],
            viewers: [],
          },
          author: actor.email ?? actor.name,
          message: body.message,
        };
        const res = this.store.publishInitial(initInput);
        return jsonResponse(
          { ok: true, mode: "created", ...res, summary: this.store.getSessionSummary() },
          201,
        );
      }

      if (body.accessPolicy) {
        const updatedPolicy = this.store.updateAccessPolicy(body.accessPolicy);
        this.disconnectPeersAffectedByPolicyUpdate(updatedPolicy);
      }

      const updInput: PublishUpdateInput = {
        htmlKey,
        assets,
        manifest: body.manifest,
        pages: pagesMap,
        defaultRoute: body.defaultRoute,
        files: body.files,
        title: body.title,
        author: actor.email ?? actor.name,
        message: body.message,
        branchId: body.branchId,
        updateAllBranches: body.updateAllBranches,
        overwriteProse: body.overwriteProse,
        overwriteAllBranches: body.overwriteAllBranches,
      };
      const res = this.store.publishUpdate(updInput);
      // Broadcast sync_complete so every connected collaborator browser reloads fresh Pass-1 HTML
      // while automatically re-applying their live Yjs prose edits on top!
      const nextPass1 = this.store.getPass1Version(res.pass1VersionId);
      for (const bId of res.updatedBranches) {
        for (const peer of this.wsPeers) {
          if (peer.branchId !== bId) continue;
          const pManifest = nextPass1
            ? (resolvePass1Page(nextPass1, peer.pageRoute)?.manifest ?? body.manifest)
            : body.manifest;
          peer.sendText(
            JSON.stringify({
              type: "sync_complete",
              manifest: pManifest,
              pass1VersionId: res.pass1VersionId,
            } satisfies ServerToClientMessage),
          );
        }
        for (const peer of this.ssePeers.values()) {
          if (peer.branchId !== bId) continue;
          const pManifest = nextPass1
            ? (resolvePass1Page(nextPass1, peer.pageRoute)?.manifest ?? body.manifest)
            : body.manifest;
          peer.sendEvent(
            "json",
            JSON.stringify({
              type: "sync_complete",
              manifest: pManifest,
              pass1VersionId: res.pass1VersionId,
            } satisfies ServerToClientMessage),
          );
        }
      }
      this.broadcastHistoryUpdated(res.revision);
      return jsonResponse({
        ok: true,
        mode: "updated",
        ...res,
        summary: this.store.getSessionSummary(),
      });
    }

    if (!this.store.isInitialized()) {
      return jsonResponse({ error: "Session not found" }, 404);
    }

    // GET /admin/sessions/:id/pull?branch=...&rev=...&sinceRev=...
    if (pathname.endsWith("/pull") && req.method === "GET") {
      const branchId = url.searchParams.get("branch") || undefined;
      const revId = url.searchParams.get("rev") || undefined;
      const sinceRev = url.searchParams.get("sinceRev") || undefined;
      try {
        const exported = this.store.exportForPull({ branchId, revId, sinceRev });
        return jsonResponse(exported);
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 404);
      }
    }

    // GET /admin/sessions/:id/log
    if (pathname.endsWith("/log") && req.method === "GET") {
      this.store.flushDirtyCheckpoints();
      return jsonResponse(this.store.getHistoryTree());
    }

    // GET /admin/sessions/:id/access
    if (pathname.endsWith("/access") && req.method === "GET") {
      return jsonResponse({
        ok: true,
        sessionId: this.store.getSessionId(),
        accessPolicy: this.store.getAccessPolicy(),
        branches: this.store.listBranches(),
        summary: this.store.getSessionSummary(),
      });
    }

    // PATCH /admin/sessions/:id/access
    if (pathname.endsWith("/access") && req.method === "PATCH") {
      const patch = (await req.json()) as Partial<SessionAccessPolicy>;
      const updated = this.store.updateAccessPolicy(patch);
      this.disconnectPeersAffectedByPolicyUpdate(updated);
      return jsonResponse({
        ok: true,
        accessPolicy: updated,
        summary: this.store.getSessionSummary(),
      });
    }

    // DELETE /admin/sessions/:id (revoke by default; `?purge=1` permanently wipes all SQLite state)
    if (req.method === "DELETE") {
      const purge =
        url.searchParams.get("purge") === "1" || url.searchParams.get("purge") === "true";
      if (purge) {
        const sid = sessionIdFromPath || this.store.getSessionId();
        for (const peer of Array.from(this.wsPeers)) {
          peer.close(4000, "Session purged by host");
        }
        for (const peer of Array.from(this.ssePeers.values())) {
          peer.close();
        }
        this.store.purge();
        return jsonResponse({
          ok: true,
          purged: true,
          sessionId: sid,
        });
      }
      this.store.revoke();
      for (const peer of Array.from(this.wsPeers)) {
        peer.close(4000, "Session revoked by host");
      }
      for (const peer of Array.from(this.ssePeers.values())) {
        peer.close();
      }
      return jsonResponse({
        ok: true,
        revoked: true,
        summary: this.store.getSessionSummary(),
      });
    }

    return jsonResponse({ error: "Unknown admin route" }, 404);
  }

  public notifyDirty(): void {
    this.onScheduleAutoCheckpoint?.();
  }
}

async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const hashBuf = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
