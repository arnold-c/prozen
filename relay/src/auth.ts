import {
  type BranchAccessScope,
  type CollaboratorPermissionOverride,
  type CommentPermissionLevel,
  type SessionCapabilities,
  type SessionRole,
  normalizeBranchScope,
} from "@prozen/shared";

/**
 * Runtime-agnostic WebCrypto authentication & authorization for the Prozen Relay
 * (works identically on Cloudflare Workers and Bun).
 *
 * Defense-in-depth layers:
 * 1. Host Admin endpoints (`/admin/*`) require a dedicated `hostSecret` Bearer token
 *    (and in production, a Cloudflare Access Service Token at the edge). Collaborator
 *    OAuth JWTs are NEVER accepted for `/admin/*`.
 * 2. Collaborator session routes (`/s/:id/*`) verify Cloudflare Access RS256 JWTs
 *    (`Cf-Access-Jwt-Assertion` / `CF_Authorization`) against the team's JWKS endpoint
 *    when configured, AND enforce per-session email allowlists / capability tokens
 *    mapped to explicit roles (`editor`, `commenter`, `viewer`).
 * 3. Relay sessions ALWAYS disable `canResync` and `canFullRender` — collaborators
 *    never get access to Quarto or code execution.
 */

export interface CfAccessConfig {
  /** Cloudflare Zero Trust team domain, e.g. `"myteam.cloudflareaccess.com"` */
  teamDomain: string;
  /** Cloudflare Access Application Audience (AUD) tag */
  aud: string;
}

export interface OidcJwtConfig {
  /** Expected JWT issuer URL, e.g. `"https://accounts.google.com"` or `"https://auth.myuni.edu"` */
  issuer: string;
  /** JWKS URL returning RS256 public keys (`{ keys: [...] }`) */
  jwksUri: string;
  /** Expected JWT audience (`aud`) */
  audience: string;
  /** Optional custom HTTP header carrying the JWT (defaults to `X-Auth-Request-Access-Token` / `Authorization: Bearer`) */
  headerName?: string;
  /** Optional cookie name carrying the JWT */
  cookieName?: string;
}

export interface TrustedProxyAuthConfig {
  /**
   * HTTP header injected by a trusted reverse proxy (e.g. OAuth2-Proxy `X-Forwarded-Email`,
   * Authelia `Remote-Email`, Tailscale `Tailscale-User-Login`). ONLY enable when the relay
   * is strictly unreachable except through that reverse proxy!
   */
  emailHeader: string;
  /** Optional display name header (e.g. `Remote-Name` or `X-Forwarded-User`) */
  nameHeader?: string;
}

export interface RelayAuthConfig {
  /** Secret bearer token required for all `/admin/*` host CLI routes */
  hostSecret: string;
  /** Optional host email (automatically granted `"host"` role on sessions when logging in via Access/OIDC/Proxy) */
  hostEmail?: string;
  /** Optional Cloudflare Access JWT verification settings */
  cfAccess?: CfAccessConfig;
  /** Optional provider-agnostic OIDC RS256 JWKS JWT verification settings */
  oidc?: OidcJwtConfig;
  /** Optional trusted reverse-proxy header identity (only when behind a locked-down proxy) */
  trustedProxyAuth?: TrustedProxyAuthConfig;
  /** Optional injectable JWKS fetcher (used for testing key verification & rotation) */
  fetchJwks?: (certsUrl: string) => Promise<JwksPayload>;
  /** Optional clock override in epoch seconds (for deterministic tests) */
  nowSec?: () => number;
}

export interface SessionAccessPolicy {
  /** Verified host email (always granted `"host"` role in browser if authenticated via Access) */
  hostEmail?: string;
  /** Allowed collaborator emails by role (normalized lowercase) */
  editors: string[];
  commenters: string[];
  viewers: string[];
  /** Optional capability tokens (layered with Access or used standalone in dev/non-Access setups) */
  editToken?: string;
  commentToken?: string;
  viewToken?: string;
  /** Require a valid session capability token IN ADDITION to Cloudflare Access JWT */
  requireToken?: boolean;
  /** ISO expiration timestamp (optional TTL) */
  expiresAt?: string | null;
  /** True once revoked by host */
  revoked?: boolean;
  /**
   * Default branch visibility for `commenter` role.
   * Defaults to `"main"` (commenters see only `main` unless opened to `"all"` or named branches).
   */
  commenterBranches?: BranchAccessScope;
  /**
   * Whether `commenter` role can inspect revision history on their allowed branch(es).
   * Defaults to `true`.
   */
  commenterHistory?: boolean;
  /**
   * Default comment action level for `commenter` role (`"own"` | `"resolve"` | `"moderate"` | `"none"`).
   * Defaults to `"own"` (create, reply, and resolve/delete own comments).
   */
  commenterCommentLevel?: CommentPermissionLevel;
  /**
   * Default branch visibility for `viewer` role.
   * Defaults to `"main"` (viewers see only `main` unless opened via explicit flag).
   */
  viewerBranches?: BranchAccessScope;
  /**
   * Whether `viewer` role can inspect revision history.
   * Defaults to `false` (viewers see only the live document with no version history unless opted in).
   */
  viewerHistory?: boolean;
  /**
   * Optional per-collaborator overrides keyed by lowercase email address.
   * Allows assigning distinct branch scopes, history access, and comment action levels per person.
   */
  collaboratorPermissions?: Record<string, CollaboratorPermissionOverride>;
}

export interface AuthenticatedActor {
  role: SessionRole;
  name: string;
  email?: string;
  capabilities: SessionCapabilities;
  authMethod:
    | "host_secret"
    | "cf_access"
    | "cf_access+token"
    | "oidc"
    | "oidc+token"
    | "proxy"
    | "proxy+token"
    | "token";
}

export interface JwkKey {
  kid?: string;
  kty: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

export interface JwksPayload {
  keys: JwkKey[];
}

export interface VerifiedCfAccessClaims {
  email: string;
  name?: string;
  sub?: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const jwksCache = new Map<string, { fetchedAt: number; keys: JwkKey[] }>();

export function clearJwksCache(): void {
  jwksCache.clear();
}

/**
 * Constant-time string comparison to prevent timing side-channels on bearer/capability tokens.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function findCollaboratorOverride(
  policy: SessionAccessPolicy | undefined,
  email: string | undefined,
): CollaboratorPermissionOverride | undefined {
  if (!policy?.collaboratorPermissions || !email) return undefined;
  const norm = email.trim().toLowerCase();
  if (!norm) return undefined;
  const direct = policy.collaboratorPermissions[norm];
  if (direct) return direct;
  for (const [key, val] of Object.entries(policy.collaboratorPermissions)) {
    if (key.trim().toLowerCase() === norm) return val;
  }
  return undefined;
}

function isValidCommentLevel(val: unknown): val is CommentPermissionLevel {
  return val === "none" || val === "own" || val === "resolve" || val === "moderate";
}

export function capabilitiesForRelayRole(
  role: SessionRole,
  policy?: SessionAccessPolicy,
  email?: string,
): SessionCapabilities {
  if (role === "host") {
    return {
      canEdit: true,
      canComment: true,
      canResync: false,
      canFullRender: false,
      canCheckpoint: true,
      canRollback: true,
      canBranch: true,
      canViewHistory: true,
      canViewAllBranches: true,
      allowedBranches: "all",
      commentLevel: "moderate",
      canResolveAnyComment: true,
      canDeleteAnyComment: true,
    };
  }

  const override = findCollaboratorOverride(policy, email);

  if (role === "editor") {
    const canViewHistory = override?.canViewHistory ?? true;
    const allowedBranches = normalizeBranchScope(override?.branches, "all");
    const commentLevel: CommentPermissionLevel = isValidCommentLevel(override?.commentLevel)
      ? override.commentLevel
      : "moderate";
    return {
      canEdit: true,
      canComment: commentLevel !== "none",
      canResync: false,
      canFullRender: false,
      canCheckpoint: true,
      canRollback: canViewHistory,
      canBranch: canViewHistory,
      canViewHistory,
      canViewAllBranches: allowedBranches === "all",
      allowedBranches,
      commentLevel,
      canResolveAnyComment: commentLevel === "resolve" || commentLevel === "moderate",
      canDeleteAnyComment: commentLevel === "moderate",
    };
  }

  if (role === "commenter") {
    const canViewHistory = override?.canViewHistory ?? policy?.commenterHistory ?? true;
    const allowedBranches = normalizeBranchScope(
      override?.branches ?? policy?.commenterBranches,
      "main",
    );
    const defaultCommentLevel: CommentPermissionLevel = isValidCommentLevel(
      policy?.commenterCommentLevel,
    )
      ? policy.commenterCommentLevel
      : "own";
    const commentLevel: CommentPermissionLevel = isValidCommentLevel(override?.commentLevel)
      ? override.commentLevel
      : defaultCommentLevel;
    return {
      canEdit: false,
      canComment: commentLevel !== "none",
      canResync: false,
      canFullRender: false,
      canCheckpoint: false,
      canRollback: false,
      canBranch: false,
      canViewHistory,
      canViewAllBranches: allowedBranches === "all",
      allowedBranches,
      commentLevel,
      canResolveAnyComment: commentLevel === "resolve" || commentLevel === "moderate",
      canDeleteAnyComment: commentLevel === "moderate",
    };
  }

  // role === "viewer" (always strictly read-only; no commenting unless assigned commenter role)
  const canViewHistory = override?.canViewHistory ?? policy?.viewerHistory ?? false;
  const allowedBranches = normalizeBranchScope(
    override?.branches ?? policy?.viewerBranches,
    "main",
  );
  return {
    canEdit: false,
    canComment: false,
    canResync: false,
    canFullRender: false,
    canCheckpoint: false,
    canRollback: false,
    canBranch: false,
    canViewHistory,
    canViewAllBranches: allowedBranches === "all",
    allowedBranches,
    commentLevel: "none",
    canResolveAnyComment: false,
    canDeleteAnyComment: false,
  };
}

function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const bin = atob(padded);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function decodeJwtPart<T>(part: string): T | null {
  try {
    const bytes = base64UrlToBytes(part);
    const json = new TextDecoder().decode(bytes);
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

export function parseCookieHeader(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function extractAccessJwt(req: Request): string | null {
  const headerJwt = req.headers.get("cf-access-jwt-assertion")?.trim();
  if (headerJwt) return headerJwt;
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  return cookies["CF_Authorization"]?.trim() || null;
}

export function extractSessionToken(req: Request, url?: URL): string | null {
  const parsedUrl = url ?? new URL(req.url);
  const queryToken = parsedUrl.searchParams.get("token")?.trim();
  if (queryToken) return queryToken;
  const headerToken = req.headers.get("x-prozen-token")?.trim();
  if (headerToken) return headerToken;
  const cookies = parseCookieHeader(req.headers.get("cookie"));
  return cookies["prozen_session_token"]?.trim() || null;
}

function extractHostBearer(req: Request): string | null {
  const auth = req.headers.get("authorization")?.trim();
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim() || null;
  }
  return req.headers.get("x-prozen-host-token")?.trim() || null;
}

function normalizeTeamDomain(domain: string): string {
  return domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
}

async function loadJwks(
  certsUrl: string,
  forceRefresh: boolean,
  fetchJwks?: (url: string) => Promise<JwksPayload>,
): Promise<JwkKey[]> {
  const now = Date.now();
  const cached = jwksCache.get(certsUrl);
  if (!forceRefresh && cached && now - cached.fetchedAt < JWKS_CACHE_TTL_MS) {
    return cached.keys;
  }

  let payload: JwksPayload;
  if (fetchJwks) {
    payload = await fetchJwks(certsUrl);
  } else {
    const res = await fetch(certsUrl, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      throw new Error(`Failed to fetch Cloudflare Access JWKS (${res.status})`);
    }
    payload = (await res.json()) as JwksPayload;
  }

  const keys = Array.isArray(payload?.keys) ? payload.keys : [];
  jwksCache.set(certsUrl, { fetchedAt: now, keys });
  return keys;
}

/**
 * Cryptographically verify any standard RS256 OIDC / JWKS JWT using WebCrypto.
 */
export async function verifyRs256JwksJwt(
  token: string,
  config: { issuer: string; jwksUri: string; audience: string; label?: string },
  options?: { fetchJwks?: (url: string) => Promise<JwksPayload>; nowSec?: () => number },
): Promise<{ ok: true; claims: VerifiedCfAccessClaims } | { ok: false; reason: string }> {
  const label = config.label ?? "OIDC";
  const parts = token.split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "Malformed JWT structure" };
  }

  const [rawHeader, rawPayload, rawSig] = parts as [string, string, string];
  const header = decodeJwtPart<{ alg?: string; kid?: string; typ?: string }>(rawHeader);
  const payload = decodeJwtPart<Partial<VerifiedCfAccessClaims>>(rawPayload);

  if (!header || !payload) {
    return { ok: false, reason: "Unreadable JWT header or payload" };
  }
  if (header.alg !== "RS256") {
    return { ok: false, reason: `Unsupported JWT algorithm: ${String(header.alg)}` };
  }

  const now = options?.nowSec ? options.nowSec() : Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || now >= payload.exp) {
    return { ok: false, reason: `${label} JWT has expired` };
  }
  if (typeof payload.nbf === "number" && now < payload.nbf - 60) {
    return { ok: false, reason: `${label} JWT is not yet valid` };
  }

  const expectedIss = config.issuer.trim().replace(/\/+$/, "").toLowerCase();
  const actualIss = typeof payload.iss === "string" ? payload.iss.replace(/\/+$/, "").toLowerCase() : "";
  if (actualIss !== expectedIss) {
    return { ok: false, reason: `Unexpected JWT issuer: ${actualIss || "(missing)"}` };
  }

  const audMatches =
    typeof payload.aud === "string"
      ? payload.aud === config.audience
      : Array.isArray(payload.aud)
        ? payload.aud.includes(config.audience)
        : false;
  if (!audMatches) {
    return { ok: false, reason: `${label} JWT audience mismatch` };
  }

  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  if (!email) {
    return { ok: false, reason: `${label} JWT is missing email claim` };
  }

  let keys: JwkKey[];
  try {
    keys = await loadJwks(config.jwksUri, false, options?.fetchJwks);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : `Failed to load ${label} keys`,
    };
  }

  const findCandidates = (list: JwkKey[]) =>
    header.kid ? list.filter((k) => k.kid === header.kid && k.kty === "RSA") : list.filter((k) => k.kty === "RSA");

  let candidates = findCandidates(keys);
  if (candidates.length === 0 && header.kid) {
    // Key rotation fallback: refresh JWKS once
    try {
      keys = await loadJwks(config.jwksUri, true, options?.fetchJwks);
      candidates = findCandidates(keys);
    } catch {
      // Ignore refresh error; will return unknown key below
    }
  }

  if (candidates.length === 0) {
    return { ok: false, reason: `No matching JWKS key found for kid=${header.kid ?? "(none)"}` };
  }

  const signedData = new TextEncoder().encode(`${rawHeader}.${rawPayload}`);
  const sigBytes = base64UrlToBytes(rawSig);

  for (const jwk of candidates) {
    try {
      const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        jwk as JsonWebKey,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigBytes, signedData);
      if (valid) {
        return {
          ok: true,
          claims: {
            email,
            name: typeof payload.name === "string" ? payload.name.trim() : undefined,
            sub: typeof payload.sub === "string" ? payload.sub : undefined,
            iss: actualIss,
            aud: payload.aud!,
            exp: payload.exp,
            nbf: payload.nbf,
          },
        };
      }
    } catch {
      // Try next candidate JWK
    }
  }

  return { ok: false, reason: `Invalid ${label} JWT signature` };
}

/**
 * Cryptographically verify a Cloudflare Zero Trust Access RS256 JWT using WebCrypto.
 */
export async function verifyCloudflareAccessJwt(
  token: string,
  config: CfAccessConfig,
  options?: { fetchJwks?: (url: string) => Promise<JwksPayload>; nowSec?: () => number },
): Promise<{ ok: true; claims: VerifiedCfAccessClaims } | { ok: false; reason: string }> {
  const normDomain = normalizeTeamDomain(config.teamDomain);
  const expectedIss = `https://${normDomain}`;
  return verifyRs256JwksJwt(
    token,
    {
      issuer: expectedIss,
      jwksUri: `${expectedIss}/cdn-cgi/access/certs`,
      audience: config.aud,
      label: "Cloudflare Access",
    },
    options,
  );
}

function displayNameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? email;
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ") || email;
}

export function resolveEmailRole(
  email: string,
  policy: SessionAccessPolicy,
  hostEmail?: string,
): SessionRole | null {
  const norm = email.trim().toLowerCase();
  if (!norm) return null;
  const effectiveHost = (policy.hostEmail || hostEmail || "").trim().toLowerCase();
  if (effectiveHost && norm === effectiveHost) return "host";

  const has = (list: string[]) => list.some((e) => e.trim().toLowerCase() === norm || e.trim() === "*");
  if (has(policy.editors)) return "editor";
  if (has(policy.commenters)) return "commenter";
  if (has(policy.viewers)) return "viewer";
  return null;
}

function resolveTokenRole(token: string, policy: SessionAccessPolicy): SessionRole | null {
  if (policy.editToken && constantTimeEqual(token, policy.editToken)) return "editor";
  if (policy.commentToken && constantTimeEqual(token, policy.commentToken)) return "commenter";
  if (policy.viewToken && constantTimeEqual(token, policy.viewToken)) return "viewer";
  return null;
}

const ROLE_RANK: Record<SessionRole, number> = {
  viewer: 1,
  commenter: 2,
  editor: 3,
  host: 4,
};

/**
 * Authorize a Host CLI request to `/admin/*`.
 * Strictly requires `hostSecret`; collaborator OAuth JWTs can NEVER authorize `/admin/*`.
 */
export function verifyHostAdminRequest(
  req: Request,
  config: RelayAuthConfig,
): { ok: true; actor: AuthenticatedActor } | { ok: false; status: number; error: string } {
  if (!config.hostSecret || config.hostSecret.length < 16) {
    return { ok: false, status: 500, error: "Relay hostSecret is not configured (min 16 chars)" };
  }
  const bearer = extractHostBearer(req);
  if (!bearer || !constantTimeEqual(bearer, config.hostSecret)) {
    return { ok: false, status: 403, error: "Host admin authorization required" };
  }

  const email =
    req.headers.get("cf-access-authenticated-user-email")?.trim().toLowerCase() ||
    config.hostEmail?.trim().toLowerCase() ||
    undefined;

  return {
    ok: true,
    actor: {
      role: "host",
      email,
      name: email ? displayNameFromEmail(email) : "Host",
      capabilities: capabilitiesForRelayRole("host"),
      authMethod: "host_secret",
    },
  };
}

function extractOidcJwt(req: Request, oidc: OidcJwtConfig): string | null {
  if (oidc.headerName) {
    const val = req.headers.get(oidc.headerName)?.trim();
    if (val) return val.startsWith("Bearer ") ? val.slice(7).trim() : val;
  }
  const forwarded = req.headers.get("x-auth-request-access-token")?.trim();
  if (forwarded) return forwarded;
  const authz = req.headers.get("authorization")?.trim();
  if (authz && authz.toLowerCase().startsWith("bearer ")) {
    const tok = authz.slice(7).trim();
    if (tok.split(".").length === 3) return tok;
  }
  if (oidc.cookieName) {
    const cookies = parseCookieHeader(req.headers.get("cookie"));
    const c = cookies[oidc.cookieName]?.trim();
    if (c) return c;
  }
  return null;
}

function authorizeVerifiedIdentity(
  email: string,
  displayName: string | undefined,
  baseMethod: "cf_access" | "oidc" | "proxy",
  sessionToken: string | null,
  policy: SessionAccessPolicy,
  config: RelayAuthConfig,
): { ok: true; actor: AuthenticatedActor } | { ok: false; status: number; error: string } {
  const normEmail = email.trim().toLowerCase();
  const emailRole = resolveEmailRole(normEmail, policy, config.hostEmail);
  const tokenRole = sessionToken ? resolveTokenRole(sessionToken, policy) : null;

  if (policy.requireToken && emailRole !== "host" && !tokenRole) {
    return { ok: false, status: 403, error: "Valid session invite token required" };
  }

  const hasEmailAllowlist =
    policy.editors.length > 0 || policy.commenters.length > 0 || policy.viewers.length > 0;

  let finalRole: SessionRole | null = null;
  if (emailRole === "host") {
    finalRole = "host";
  } else if (hasEmailAllowlist && policy.requireToken) {
    if (emailRole && tokenRole) {
      finalRole = ROLE_RANK[emailRole] <= ROLE_RANK[tokenRole] ? emailRole : tokenRole;
    }
  } else if (hasEmailAllowlist) {
    finalRole = emailRole;
  } else {
    finalRole = tokenRole;
  }

  if (!finalRole) {
    return {
      ok: false,
      status: 403,
      error: `Account ${normEmail} is not authorized for this Prozen session`,
    };
  }

  const authMethod = tokenRole ? (`${baseMethod}+token` as const) : baseMethod;
  return {
    ok: true,
    actor: {
      role: finalRole,
      email: normEmail,
      name: displayName || displayNameFromEmail(normEmail),
      capabilities: capabilitiesForRelayRole(finalRole, policy, normEmail),
      authMethod,
    },
  };
}

/**
 * Authenticate and authorize a collaborator (or host in browser) against a session's access policy.
 */
export async function authenticateSessionRequest(
  req: Request,
  policy: SessionAccessPolicy,
  config: RelayAuthConfig,
  url?: URL,
): Promise<{ ok: true; actor: AuthenticatedActor } | { ok: false; status: number; error: string }> {
  if (policy.revoked) {
    return { ok: false, status: 410, error: "This shared Prozen session has been revoked" };
  }
  if (policy.expiresAt) {
    const expMs = Date.parse(policy.expiresAt);
    const nowMs = config.nowSec ? config.nowSec() * 1000 : Date.now();
    if (Number.isFinite(expMs) && nowMs >= expMs) {
      return { ok: false, status: 410, error: "This shared Prozen session has expired" };
    }
  }

  // Host bearer secret also works for direct session inspection/testing
  const hostBearer = extractHostBearer(req);
  if (hostBearer && config.hostSecret && constantTimeEqual(hostBearer, config.hostSecret)) {
    const email = config.hostEmail?.trim().toLowerCase();
    return {
      ok: true,
      actor: {
        role: "host",
        email,
        name: email ? displayNameFromEmail(email) : "Host",
        capabilities: capabilitiesForRelayRole("host"),
        authMethod: "host_secret",
      },
    };
  }

  const sessionToken = extractSessionToken(req, url);

  // Mode 1: Cloudflare Access OAuth / 2FA JWT verification
  if (config.cfAccess) {
    const jwt = extractAccessJwt(req);
    if (!jwt) {
      return { ok: false, status: 401, error: "Cloudflare Access login required" };
    }
    const verified = await verifyCloudflareAccessJwt(jwt, config.cfAccess, {
      fetchJwks: config.fetchJwks,
      nowSec: config.nowSec,
    });
    if (!verified.ok) {
      return { ok: false, status: 401, error: verified.reason };
    }
    return authorizeVerifiedIdentity(
      verified.claims.email,
      verified.claims.name,
      "cf_access",
      sessionToken,
      policy,
      config,
    );
  }

  // Mode 2: Provider-agnostic OIDC RS256 JWKS JWT verification (Auth0, Keycloak, Authentik, etc.)
  if (config.oidc) {
    const jwt = extractOidcJwt(req, config.oidc);
    if (!jwt) {
      return { ok: false, status: 401, error: "OIDC authentication required" };
    }
    const verified = await verifyRs256JwksJwt(jwt, config.oidc, {
      fetchJwks: config.fetchJwks,
      nowSec: config.nowSec,
    });
    if (!verified.ok) {
      return { ok: false, status: 401, error: verified.reason };
    }
    return authorizeVerifiedIdentity(
      verified.claims.email,
      verified.claims.name,
      "oidc",
      sessionToken,
      policy,
      config,
    );
  }

  // Mode 3: Trusted reverse-proxy identity header (OAuth2-Proxy, Authelia, Caddy, Tailscale)
  if (config.trustedProxyAuth) {
    const proxyEmail = req.headers.get(config.trustedProxyAuth.emailHeader)?.trim().toLowerCase();
    if (!proxyEmail) {
      return { ok: false, status: 401, error: "Reverse proxy authentication required" };
    }
    const proxyName = config.trustedProxyAuth.nameHeader
      ? req.headers.get(config.trustedProxyAuth.nameHeader)?.trim() || undefined
      : undefined;
    return authorizeVerifiedIdentity(proxyEmail, proxyName, "proxy", sessionToken, policy, config);
  }

  // Mode 4: Capability token mode (when no upstream identity provider is configured)
  if (!sessionToken) {
    return { ok: false, status: 401, error: "Session invite token required" };
  }
  const tokenRole = resolveTokenRole(sessionToken, policy);
  if (!tokenRole) {
    return { ok: false, status: 403, error: "Invalid session invite token" };
  }

  return {
    ok: true,
    actor: {
      role: tokenRole,
      name: tokenRole === "viewer" ? "Viewer" : "Collaborator",
      capabilities: capabilitiesForRelayRole(tokenRole, policy),
      authMethod: "token",
    },
  };
}
