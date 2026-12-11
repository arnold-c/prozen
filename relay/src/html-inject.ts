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

export function rewriteRelayAssetUrls(
  html: string,
  basePath: string,
  allowedAssets: Record<string, unknown>,
): string {
  const normalizedBase = basePath.replace(/\/+$/, "");

  return html.replace(
    /(\b(?:src|href|poster|data-src)\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, quote: string, rawUrl: string) => {
      const splitIdx = rawUrl.search(/[?#]/);
      const suffix = splitIdx === -1 ? "" : rawUrl.slice(splitIdx);
      const norm = normalizeRelAssetUrl(rawUrl);
      if (!norm) return full;

      // Match exact normalized key or leading-slash stripped key
      const key =
        norm in allowedAssets
          ? norm
          : norm.replace(/^\/+/, "") in allowedAssets
            ? norm.replace(/^\/+/, "")
            : null;
      if (!key) return full;

      const encodedPath = key
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      return `${prefix}${quote}${normalizedBase}/assets/${encodedPath}${suffix}${quote}`;
    },
  );
}

export interface InjectRelayHtmlOptions {
  basePath: string;
  sessionId: string;
  branchId: string;
  allowedAssets: Record<string, unknown>;
  /** Short content hash appended as `?v=` on client.js/client.css to prevent stale browser cache across deploys */
  assetVersion?: string;
}

export function injectRelayClientRuntime(html: string, opts: InjectRelayHtmlOptions): string {
  const base = opts.basePath.replace(/\/+$/, "");
  const rewritten = rewriteRelayAssetUrls(html, base, opts.allowedAssets);
  const needsKatexCss = !/katex(?:\.min)?\.css/i.test(rewritten);
  const vQuery = opts.assetVersion ? `?v=${encodeURIComponent(opts.assetVersion)}` : "";

  const metaTags = [
    `<meta name="prozen-mode" content="relay" />`,
    `<meta name="prozen-base" content="${escapeAttr(base)}" />`,
    `<meta name="prozen-session" content="${escapeAttr(opts.sessionId)}" />`,
    `<meta name="prozen-branch" content="${escapeAttr(opts.branchId)}" />`,
  ].join("\n");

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
