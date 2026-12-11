import {
  EMBEDDED_CLIENT_CSS,
  EMBEDDED_CLIENT_JS,
  EMBEDDED_KATEX_CSS,
  EMBEDDED_KATEX_FONTS,
} from "../../client/dist/embedded.ts";
import { verifyHostAdminRequest } from "./auth.ts";
import type { CfDurableObjectState, ProzenWorkerEnv } from "./cf-types.ts";
import { CfR2AssetStore, ProzenSessionDO as BaseProzenSessionDO } from "./durable-object.ts";
import type { RelayClientAssets } from "./session-controller.ts";

/**
 * Cloudflare Worker + Durable Object entrypoint for the Prozen Collaborative Relay.
 *
 * Deploy with:
 *   cd relay && wrangler deploy
 */

const WORKER_CLIENT_ASSETS: RelayClientAssets = {
  clientJs: EMBEDDED_CLIENT_JS,
  clientCss: EMBEDDED_CLIENT_CSS,
  katexCss: EMBEDDED_KATEX_CSS,
  getKatexFont: (fontName: string) => {
    // In Cloudflare Workers bundled assets, fonts are served via KaTeX CSS / R2 or base64 if embedded
    const entry = EMBEDDED_KATEX_FONTS[fontName];
    if (!entry) return null;
    if (entry.startsWith("data:")) {
      const b64 = entry.split(",")[1] ?? "";
      const bin = atob(b64);
      const buf = new ArrayBuffer(bin.length);
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
    return null;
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

    // Host Admin session routes -> route to the session's dedicated Durable Object
    const adminSessionMatch = pathname.match(/^\/admin\/sessions\/([^/]+)/);
    if (adminSessionMatch) {
      const sessionId = adminSessionMatch[1]!;
      const id = env.PROZEN_SESSIONS.idFromName(sessionId);
      return env.PROZEN_SESSIONS.get(id).fetch(req);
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
