import { readFileSync } from "node:fs";
import luaFilterText from "../../quarto/prozen-filter.lua" with { type: "text" };
import {
  EMBEDDED_CLIENT_CSS,
  EMBEDDED_CLIENT_JS,
  EMBEDDED_KATEX_CSS,
  EMBEDDED_KATEX_FONTS,
} from "../../client/dist/embedded.ts";
import { EMBEDDED_WORKER_MJS } from "../../relay/dist/embedded-worker.ts";
import type { BundledAssets } from "./server.ts";

export const LUA_FILTER_SOURCE: string = luaFilterText;
export const EMBEDDED_WORKER_SOURCE: string = EMBEDDED_WORKER_MJS;

export function getEmbeddedKatexFontNames(): string[] {
  return Object.keys(EMBEDDED_KATEX_FONTS).sort();
}

const fontCache = new Map<string, Uint8Array<ArrayBuffer>>();

export function getBundledAssets(): BundledAssets {
  return {
    clientJs: EMBEDDED_CLIENT_JS,
    clientCss: EMBEDDED_CLIENT_CSS,
    katexCss: EMBEDDED_KATEX_CSS,
    getKatexFont(fontFile: string): Uint8Array<ArrayBuffer> | null {
      const cached = fontCache.get(fontFile);
      if (cached) return cached;
      const embeddedPath = EMBEDDED_KATEX_FONTS[fontFile];
      if (!embeddedPath) return null;
      try {
        // Works identically in dev mode and inside `bun build --compile` ($bunfs)
        const buf = readFileSync(embeddedPath);
        const bytes = new Uint8Array(buf.byteLength);
        bytes.set(buf);
        fontCache.set(fontFile, bytes);
        return bytes;
      } catch {
        return null;
      }
    },
  };
}
