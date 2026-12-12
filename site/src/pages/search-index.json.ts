import type { APIRoute } from "astro";
import { buildSearchIndex } from "../lib/search-index";

export const prerender = true;

export const GET: APIRoute = () => {
  const entries = buildSearchIndex();
  return new Response(JSON.stringify(entries), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
};
