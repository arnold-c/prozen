import {
  WORKER_CLIENT_CSS,
  WORKER_CLIENT_JS,
  WORKER_KATEX_CSS,
  WORKER_KATEX_FONTS_BASE64,
} from "../../client/dist/worker-assets.ts";
import { verifyHostAdminRequest } from "./auth.ts";
import type { CfDurableObjectState, ProzenWorkerEnv } from "./cf-types.ts";
import { CfR2AssetStore, ProzenSessionDO as BaseProzenSessionDO } from "./durable-object.ts";
import type { RelayClientAssets } from "./session-controller.ts";

/**
 * Cloudflare Worker + Durable Object entrypoint for the Prozen Collaborative Relay.
 *
 * Deploy with:
 *   bun run build:client && cd relay && npx wrangler deploy
 */

const WORKER_CLIENT_ASSETS: RelayClientAssets = {
  clientJs: WORKER_CLIENT_JS,
  clientCss: WORKER_CLIENT_CSS,
  katexCss: WORKER_KATEX_CSS,
  getKatexFont: (fontName: string) => {
    const b64 = WORKER_KATEX_FONTS_BASE64[fontName];
    if (!b64) return null;
    const bin = atob(b64);
    const buf = new ArrayBuffer(bin.length);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  },
};

export class ProzenSessionDO extends BaseProzenSessionDO {
  constructor(state: CfDurableObjectState, env: ProzenWorkerEnv) {
    super(state, env, WORKER_CLIENT_ASSETS);
  }
}

export default {
  async fetch(req: Request, env: ProzenWorkerEnv): Promise<Response> {
    const url = new URL(req.url);
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === "/health") {
      return Response.json({ status: "ok", mode: "prozen-relay" });
    }

    // Host-admin R2 bucket purge (`DELETE /admin/assets`) used by `prozen relay destroy cloudflare`
    if (pathname === "/admin/assets") {
      const admin = verifyHostAdminRequest(req, {
        hostSecret: env.PROZEN_HOST_SECRET,
        hostEmail: env.PROZEN_HOST_EMAIL,
      });
      if (!admin.ok) {
        return Response.json({ error: admin.error }, { status: admin.status });
      }
      if (req.method !== "DELETE") {
        return Response.json({ error: "Method not allowed" }, { status: 405 });
      }
      if (!env.ASSETS_BUCKET.list) {
        return Response.json({ error: "R2 bucket listing unavailable" }, { status: 501 });
      }
      const prefix = url.searchParams.get("prefix") ?? undefined;
      let cursor: string | undefined;
      let deleted = 0;
      let truncated = false;
      for (let page = 0; page < 50; page++) {
        const listed = await env.ASSETS_BUCKET.list({
          prefix,
          cursor,
          limit: 1000,
        });
        const keys = listed.objects.map((o) => o.key);
        if (keys.length > 0) {
          await env.ASSETS_BUCKET.delete(keys);
          deleted += keys.length;
        }
        truncated = Boolean(listed.truncated);
        if (!truncated || !listed.cursor) {
          truncated = false;
          break;
        }
        cursor = listed.cursor;
      }
      return Response.json({ ok: true, deleted, truncated });
    }

    // Content-addressed asset upload/check for Host CLI (`HEAD`/`PUT /admin/assets/:sha256`)
    const assetMatch = pathname.match(/^\/admin\/assets\/([a-f0-9]{64})$/i);
    if (assetMatch) {
      const admin = verifyHostAdminRequest(req, {
        hostSecret: env.PROZEN_HOST_SECRET,
        hostEmail: env.PROZEN_HOST_EMAIL,
      });
      if (!admin.ok) {
        return Response.json({ error: admin.error }, { status: admin.status });
      }
      const key = `blob/${assetMatch[1]!.toLowerCase()}`;
      const bucket = new CfR2AssetStore(env.ASSETS_BUCKET);
      if (req.method === "HEAD") {
        const exists = await bucket.has(key);
        return new Response(null, { status: exists ? 200 : 404 });
      }
      if (req.method === "PUT") {
        const contentType = req.headers.get("content-type") || "application/octet-stream";
        if (req.body) {
          await bucket.putStream(key, req.body, contentType);
        } else {
          await bucket.put(key, new Uint8Array(0), contentType);
        }
        return Response.json({ ok: true, key }, { status: 201 });
      }
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    // Host Admin session index (`GET /admin/sessions`) backed by private R2 `_index/sessions/*.json`
    if ((pathname === "/admin/sessions" || pathname === "/admin/sessions/") && req.method === "GET") {
      const admin = verifyHostAdminRequest(req, {
        hostSecret: env.PROZEN_HOST_SECRET,
        hostEmail: env.PROZEN_HOST_EMAIL,
      });
      if (!admin.ok) {
        return Response.json({ error: admin.error }, { status: admin.status });
      }
      const sessions: Array<Record<string, unknown>> = [];
      if (env.ASSETS_BUCKET.list) {
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const listed = await env.ASSETS_BUCKET.list({
            prefix: "_index/sessions/",
            cursor,
            limit: 1000,
          });
          const entries = await Promise.all(
            listed.objects.map(async (obj) => {
              try {
                const item = await env.ASSETS_BUCKET.get(obj.key);
                if (!item) return null;
                const buf = await item.arrayBuffer();
                return JSON.parse(new TextDecoder().decode(buf)) as Record<string, unknown>;
              } catch {
                return null;
              }
            }),
          );
          for (const e of entries) {
            if (e && typeof e.sessionId === "string") sessions.push(e);
          }
          if (!listed.truncated || !listed.cursor) break;
          cursor = listed.cursor;
        }
      }
      sessions.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
      return Response.json({ sessions });
    }

    // Host Admin session routes -> route to the session's dedicated Durable Object
    const adminSessionMatch = pathname.match(/^\/admin\/sessions\/([^/]+)/);
    if (adminSessionMatch) {
      const sessionId = adminSessionMatch[1]!;
      const id = env.PROZEN_SESSIONS.idFromName(sessionId);
      const res = await env.PROZEN_SESSIONS.get(id).fetch(req);
      // Keep the lightweight private R2 session index updated on host mutations
      if (res.ok && (req.method === "POST" || req.method === "PATCH" || req.method === "DELETE")) {
        try {
          const payload = (await res.clone().json()) as {
            purged?: boolean;
            summary?: Record<string, unknown>;
          };
          if (req.method === "DELETE" && payload?.purged) {
            await env.ASSETS_BUCKET.delete(`_index/sessions/${sessionId}.json`);
          } else if (payload?.summary && typeof payload.summary.sessionId === "string") {
            await env.ASSETS_BUCKET.put(
              `_index/sessions/${sessionId}.json`,
              JSON.stringify(payload.summary),
              { httpMetadata: { contentType: "application/json" } },
            );
          }
        } catch {
          // Best-effort index update
        }
      }
      return res;
    }

    // Collaborator session routes (`/s/:sessionId/...`) -> route to the session's Durable Object
    const sessionMatch = pathname.match(/^\/s\/([^/]+)/);
    if (sessionMatch) {
      const sessionId = sessionMatch[1]!;
      const id = env.PROZEN_SESSIONS.idFromName(sessionId);
      return env.PROZEN_SESSIONS.get(id).fetch(req);
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
};
