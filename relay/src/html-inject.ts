/**
 * Injects the Prozen live runtime into Pass-1 HTML served from a remote relay session
 * under `/s/<sessionId>`, rewriting ONLY allowlisted relative asset URLs to
 * `/s/<sessionId>/assets/<key>` so collaborators can never access unrelated files.
 */

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function normalizeRelAssetUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("javascript:") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/__prozen/")
  ) {
    return null;
  }
  const splitIdx = trimmed.search(/[?#]/);
  const pathPart = splitIdx === -1 ? trimmed : trimmed.slice(0, splitIdx);
  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    // Keep raw path
  }
  return decoded.replace(/^\.\//, "");
}

function resolvePosixPath(baseDir: string, relUrl: string): string {
  const rawParts = (relUrl.startsWith("/") ? relUrl.slice(1) : baseDir ? `${baseDir}/${relUrl}` : relUrl)
    .split("/");
  const stack: string[] = [];
  for (const part of rawParts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  return stack.join("/");
}

function encodePosixPath(key: string): string {
  return key
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export interface RewriteRelayUrlOptions {
  /** Active page route (e.g. "chapters/01-intro.html") for resolving relative assets & links */
  pageRoute?: string;
  /** Active branch ID so cross-page links preserve `/b/<branchId>/` when non-main */
  branchId?: string;
  /** Known page routes in a multi-page website/book bundle */
  knownRoutes?: Set<string> | string[];
}

export function rewriteRelayAssetUrls(
  html: string,
  basePath: string,
  allowedAssets: Record<string, unknown>,
  options?: RewriteRelayUrlOptions,
): string {
  const normalizedBase = basePath.replace(/\/+$/, "");
  const pageRoute = options?.pageRoute?.replace(/^\/+/, "");
  const pageDir = pageRoute && pageRoute.includes("/") ? pageRoute.slice(0, pageRoute.lastIndexOf("/")) : "";
  const routeSet =
    options?.knownRoutes instanceof Set
      ? options.knownRoutes
      : Array.isArray(options?.knownRoutes)
        ? new Set(options.knownRoutes.map((r) => r.replace(/^\/+/, "")))
        : null;
  const pageNavBase =
    options?.branchId && options.branchId !== "main"
      ? `${normalizedBase}/b/${encodeURIComponent(options.branchId)}`
      : normalizedBase;

  return html.replace(
    /(\b(?:src|href|poster|data-src)\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, rawUrl: string) => {
      const splitIdx = rawUrl.search(/[?#]/);
      const suffix = splitIdx === -1 ? "" : rawUrl.slice(splitIdx);
      const norm = normalizeRelAssetUrl(rawUrl);
      if (!norm) return full;

      const resolved = pageDir ? resolvePosixPath(pageDir, norm) : norm.replace(/^\/+/, "");

      // 1. Check if this is an internal cross-page navigation link (href="...") in a multi-page site
      if (routeSet && /^\s*href\b/i.test(prefix)) {
        const cleanCandidate = resolved.endsWith("/")
          ? `${resolved}index.html`
          : resolved || "index.html";
        const matchedRoute = routeSet.has(cleanCandidate)
          ? cleanCandidate
          : routeSet.has(`${cleanCandidate}/index.html`)
            ? `${cleanCandidate}/index.html`
            : null;
        if (matchedRoute) {
          return `${prefix}${quote}${pageNavBase}/${encodePosixPath(matchedRoute)}${suffix}${quote}`;
        }
      }

      // 2. Match allowlisted static assets (resolved against pageDir first, then raw normalized key)
      const candidates = [resolved, norm, norm.replace(/^\/+/, "")];
      const key = candidates.find((c) => c && c in allowedAssets) ?? null;
      if (!key) return full;

      return `${prefix}${quote}${normalizedBase}/assets/${encodePosixPath(key)}${suffix}${quote}`;
    },
  );
}

export interface InjectRelayHtmlOptions {
  basePath: string;
  sessionId: string;
  branchId: string;
  allowedAssets: Record<string, unknown>;
  /** Optional active page route for multi-page website/book sessions */
  pageRoute?: string;
  /** Optional known site page routes so cross-page links preserve relay & branch paths */
  knownRoutes?: Set<string> | string[];
  /** Short content hash appended as `?v=` on client.js/client.css to prevent stale browser cache across deploys */
  assetVersion?: string;
}

export function injectRelayClientRuntime(html: string, opts: InjectRelayHtmlOptions): string {
  const base = opts.basePath.replace(/\/+$/, "");
  const rewritten = rewriteRelayAssetUrls(html, base, opts.allowedAssets, {
    pageRoute: opts.pageRoute,
    branchId: opts.branchId,
    knownRoutes: opts.knownRoutes,
  });
  const needsKatexCss = !/katex(?:\.min)?\.css/i.test(rewritten);
  const vQuery = opts.assetVersion ? `?v=${encodeURIComponent(opts.assetVersion)}` : "";

  const metaTags = [
    `<meta name="prozen-mode" content="relay" />`,
    `<meta name="prozen-base" content="${escapeAttr(base)}" />`,
    `<meta name="prozen-session" content="${escapeAttr(opts.sessionId)}" />`,
    `<meta name="prozen-branch" content="${escapeAttr(opts.branchId)}" />`,
    opts.pageRoute ? `<meta name="prozen-page" content="${escapeAttr(opts.pageRoute)}" />` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const assetTags = [
    needsKatexCss ? `<link rel="stylesheet" href="${base}/__prozen/katex/katex.min.css" />` : "",
    `<link rel="stylesheet" href="${base}/__prozen/client.css${vQuery}" />`,
    `<script src="${base}/__prozen/client.js${vQuery}" defer></script>`,
  ]
    .filter(Boolean)
    .join("\n");

  let out = rewritten;
  const headIdx = out.indexOf("</head>");
  if (headIdx !== -1) {
    out = out.slice(0, headIdx) + "\n" + metaTags + "\n" + out.slice(headIdx);
  } else {
    out = metaTags + "\n" + out;
  }

  const bodyIdx = out.lastIndexOf("</body>");
  if (bodyIdx !== -1) {
    return out.slice(0, bodyIdx) + "\n" + assetTags + "\n" + out.slice(bodyIdx);
  }
  return out + "\n" + assetTags + "\n";
}

export function buildSessionTokenCookie(
  token: string,
  basePath: string,
  isHttps: boolean,
): string {
  const path = basePath.replace(/\/+$/, "") || "/";
  const parts = [
    `prozen_session_token=${encodeURIComponent(token)}`,
    `Path=${path}`,
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=604800",
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}
