import { describe, expect, test } from "bun:test";
import {
  defaultBranchForCapabilities,
  isBranchAllowedForCapabilities,
} from "@prozen/shared";
import {
  type JwksPayload,
  type RelayAuthConfig,
  type SessionAccessPolicy,
  authenticateSessionRequest,
  capabilitiesForRelayRole,
  clearJwksCache,
  verifyCloudflareAccessJwt,
  verifyHostAdminRequest,
} from "../relay/src/auth.ts";

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function generateTestRsaKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pubJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return {
    privateKey: pair.privateKey,
    jwk: {
      kid,
      kty: pubJwk.kty!,
      alg: "RS256",
      use: "sig",
      n: pubJwk.n!,
      e: pubJwk.e!,
    },
  };
}

async function signJwt(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<string> {
  const enc = new TextEncoder();
  const h = toBase64Url(enc.encode(JSON.stringify(header)));
  const p = toBase64Url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, enc.encode(`${h}.${p}`)),
  );
  return `${h}.${p}.${toBase64Url(sig)}`;
}

describe("Slice 2: Cloudflare Access RS256 JWKS auth, host admin gating, and session roles", () => {
  test("verifies valid RS256 Cloudflare Access JWTs and rejects expired/wrong-aud/tampered JWTs", async () => {
    clearJwksCache();
    const key1 = await generateTestRsaKey("kid-1");
    const key2 = await generateTestRsaKey("kid-2");
    let activeJwks: JwksPayload = { keys: [key1.jwk] };
    let fetchCount = 0;
    const fetchJwks = async () => {
      fetchCount++;
      return activeJwks;
    };

    const cfAccess = {
      teamDomain: "labteam.cloudflareaccess.com",
      aud: "aud-prozen-123",
    };
    const now = 1_800_000_000;

    // 1. Valid JWT
    const validJwt = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: "kid-1", typ: "JWT" },
      {
        iss: "https://labteam.cloudflareaccess.com",
        aud: ["aud-prozen-123"],
        email: "Alice@Uni.edu",
        name: "Alice Smith",
        exp: now + 3600,
        nbf: now - 10,
      },
    );

    const res = await verifyCloudflareAccessJwt(validJwt, cfAccess, {
      fetchJwks,
      nowSec: () => now,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.claims.email).toBe("alice@uni.edu");
      expect(res.claims.name).toBe("Alice Smith");
    }
    expect(fetchCount).toBe(1);

    // 2. Expired JWT rejected
    const expiredJwt = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: "kid-1" },
      {
        iss: "https://labteam.cloudflareaccess.com",
        aud: ["aud-prozen-123"],
        email: "alice@uni.edu",
        exp: now - 5,
      },
    );
    expect(
      (await verifyCloudflareAccessJwt(expiredJwt, cfAccess, { fetchJwks, nowSec: () => now })).ok,
    ).toBe(false);

    // 3. Wrong AUD rejected
    const wrongAudJwt = await signJwt(
      key1.privateKey,
      { alg: "RS256", kid: "kid-1" },
      {
        iss: "https://labteam.cloudflareaccess.com",
        aud: ["other-app-aud"],
        email: "alice@uni.edu",
        exp: now + 3600,
      },
    );
    expect(
      (await verifyCloudflareAccessJwt(wrongAudJwt, cfAccess, { fetchJwks, nowSec: () => now })).ok,
    ).toBe(false);

    // 4. Tampered payload rejected
    const tampered = validJwt.slice(0, -4) + "AAAA";
    expect(
      (await verifyCloudflareAccessJwt(tampered, cfAccess, { fetchJwks, nowSec: () => now })).ok,
    ).toBe(false);

    // 5. Key rotation: unknown kid triggers one JWKS refresh and succeeds with rotated key
    activeJwks = { keys: [key2.jwk] };
    const rotatedJwt = await signJwt(
      key2.privateKey,
      { alg: "RS256", kid: "kid-2" },
      {
        iss: "https://labteam.cloudflareaccess.com",
        aud: ["aud-prozen-123"],
        email: "bob@uni.edu",
        exp: now + 3600,
      },
    );
    const rotatedRes = await verifyCloudflareAccessJwt(rotatedJwt, cfAccess, {
      fetchJwks,
      nowSec: () => now,
    });
    expect(rotatedRes.ok).toBe(true);
    expect(fetchCount).toBe(2);
  });

  test("enforces host-only admin auth, email allowlists, roles, and disables Full Render/Re-sync on relay", async () => {
    clearJwksCache();
    const key = await generateTestRsaKey("kid-main");
    const now = 1_800_000_000;

    const config: RelayAuthConfig = {
      hostSecret: "super-secret-host-token-9999",
      hostEmail: "owner@lab.org",
      cfAccess: {
        teamDomain: "labteam.cloudflareaccess.com",
        aud: "aud-prozen-123",
      },
      fetchJwks: async () => ({ keys: [key.jwk] }),
      nowSec: () => now,
    };

    const policy: SessionAccessPolicy = {
      hostEmail: "owner@lab.org",
      editors: ["alice@uni.edu"],
      commenters: ["reviewer@uni.edu"],
      viewers: ["reader@uni.edu"],
      editToken: "tok-edit-1234",
      commentToken: "tok-comment-1234",
      requireToken: true,
    };

    const makeJwt = (email: string) =>
      signJwt(
        key.privateKey,
        { alg: "RS256", kid: "kid-main" },
        {
          iss: "https://labteam.cloudflareaccess.com",
          aud: ["aud-prozen-123"],
          email,
          exp: now + 3600,
        },
      );

    // Collaborator OAuth JWT MUST NEVER pass host admin endpoint!
    const aliceJwt = await makeJwt("alice@uni.edu");
    const adminByCollab = verifyHostAdminRequest(
      new Request("https://prozen.example.com/admin/sessions", {
        headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
      }),
      config,
    );
    expect(adminByCollab.ok).toBe(false);

    // Valid host bearer passes admin endpoint
    const adminByHost = verifyHostAdminRequest(
      new Request("https://prozen.example.com/admin/sessions", {
        headers: { Authorization: "Bearer super-secret-host-token-9999" },
      }),
      config,
    );
    expect(adminByHost.ok).toBe(true);

    // Alice with JWT + missing token fails when requireToken=true
    const aliceNoTok = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo", {
        headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
      }),
      policy,
      config,
    );
    expect(aliceNoTok.ok).toBe(false);

    // Alice with JWT + editToken gets editor capabilities (and NEVER Full Render / Re-sync!)
    const aliceOk = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo?token=tok-edit-1234", {
        headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
      }),
      policy,
      config,
    );
    expect(aliceOk.ok).toBe(true);
    if (aliceOk.ok) {
      expect(aliceOk.actor.role).toBe("editor");
      expect(aliceOk.actor.email).toBe("alice@uni.edu");
      expect(aliceOk.actor.capabilities.canEdit).toBe(true);
      expect(aliceOk.actor.capabilities.canBranch).toBe(true);
      expect(aliceOk.actor.capabilities.canFullRender).toBe(false);
      expect(aliceOk.actor.capabilities.canResync).toBe(false);
    }

    // Reviewer with commenter email + even editToken is clamped to commenter (more restrictive role!)
    const reviewerJwt = await makeJwt("reviewer@uni.edu");
    const reviewerRes = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo?token=tok-edit-1234", {
        headers: { "Cf-Access-Jwt-Assertion": reviewerJwt },
      }),
      policy,
      config,
    );
    expect(reviewerRes.ok).toBe(true);
    if (reviewerRes.ok) {
      expect(reviewerRes.actor.role).toBe("commenter");
      expect(reviewerRes.actor.capabilities.canEdit).toBe(false);
      expect(reviewerRes.actor.capabilities.canComment).toBe(true);
      expect(reviewerRes.actor.capabilities.canBranch).toBe(false);
    }

    // Unlisted user rejected even with valid Access JWT + editToken
    const strangerJwt = await makeJwt("stranger@evil.com");
    const strangerRes = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo?token=tok-edit-1234", {
        headers: { "Cf-Access-Jwt-Assertion": strangerJwt },
      }),
      policy,
      config,
    );
    expect(strangerRes.ok).toBe(false);

    // Revoked session rejected
    const revokedRes = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo?token=tok-edit-1234", {
        headers: { "Cf-Access-Jwt-Assertion": aliceJwt },
      }),
      { ...policy, revoked: true },
      config,
    );
    expect(revokedRes.ok).toBe(false);
    if (!revokedRes.ok) expect(revokedRes.status).toBe(410);
  });

  test("enforces role viewing defaults, session opt-in flags, and per-collaborator permission overrides", async () => {
    const key = await generateTestRsaKey("kid-perms");
    const now = 1_700_005_000;

    const config: RelayAuthConfig = {
      hostSecret: "super-secret-host-token-9999",
      hostEmail: "owner@lab.org",
      cfAccess: {
        teamDomain: "labteam.cloudflareaccess.com",
        aud: "aud-prozen-perms",
      },
      fetchJwks: async () => ({ keys: [key.jwk] }),
      nowSec: () => now,
    };

    const makeJwt = (email: string) =>
      signJwt(
        key.privateKey,
        { alg: "RS256", kid: "kid-perms" },
        {
          iss: "https://labteam.cloudflareaccess.com",
          aud: ["aud-prozen-perms"],
          email,
          exp: now + 3600,
        },
      );

    // 1. Default policy (no explicit viewing/comment overrides)
    const defaultPolicy: SessionAccessPolicy = {
      hostEmail: "owner@lab.org",
      editors: ["alice@uni.edu"],
      commenters: ["bob@uni.edu"],
      viewers: ["dave@uni.edu"],
    };

    const hostCaps = capabilitiesForRelayRole("host", defaultPolicy, "owner@lab.org");
    expect(hostCaps.canViewHistory).toBe(true);
    expect(hostCaps.allowedBranches).toBe("all");
    expect(hostCaps.commentLevel).toBe("moderate");
    expect(hostCaps.canResolveAnyComment).toBe(true);
    expect(hostCaps.canDeleteAnyComment).toBe(true);

    const aliceCaps = capabilitiesForRelayRole("editor", defaultPolicy, "alice@uni.edu");
    expect(aliceCaps.canViewHistory).toBe(true);
    expect(aliceCaps.allowedBranches).toBe("all");
    expect(aliceCaps.commentLevel).toBe("moderate");

    // Commenter default: main branch only, main history visible, "own" comment level
    const bobRes = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo", {
        headers: { "Cf-Access-Jwt-Assertion": await makeJwt("bob@uni.edu") },
      }),
      defaultPolicy,
      config,
    );
    expect(bobRes.ok).toBe(true);
    if (bobRes.ok) {
      expect(bobRes.actor.role).toBe("commenter");
      expect(bobRes.actor.capabilities.canViewHistory).toBe(true);
      expect(bobRes.actor.capabilities.allowedBranches).toBe("main");
      expect(bobRes.actor.capabilities.canViewAllBranches).toBe(false);
      expect(bobRes.actor.capabilities.commentLevel).toBe("own");
      expect(bobRes.actor.capabilities.canResolveAnyComment).toBe(false);
      expect(bobRes.actor.capabilities.canDeleteAnyComment).toBe(false);
      expect(isBranchAllowedForCapabilities("main", bobRes.actor.capabilities)).toBe(true);
      expect(isBranchAllowedForCapabilities("alt-draft", bobRes.actor.capabilities)).toBe(false);
    }

    // Viewer default: main branch only, NO history, NO commenting
    const daveRes = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo", {
        headers: { "Cf-Access-Jwt-Assertion": await makeJwt("dave@uni.edu") },
      }),
      defaultPolicy,
      config,
    );
    expect(daveRes.ok).toBe(true);
    if (daveRes.ok) {
      expect(daveRes.actor.role).toBe("viewer");
      expect(daveRes.actor.capabilities.canViewHistory).toBe(false);
      expect(daveRes.actor.capabilities.allowedBranches).toBe("main");
      expect(daveRes.actor.capabilities.canViewAllBranches).toBe(false);
      expect(daveRes.actor.capabilities.canComment).toBe(false);
      expect(daveRes.actor.capabilities.commentLevel).toBe("none");
    }

    // 2. Session-level opt-ins + distinct per-collaborator overrides
    const customPolicy: SessionAccessPolicy = {
      hostEmail: "owner@lab.org",
      editors: ["alice@uni.edu"],
      commenters: ["bob@uni.edu", "carol@uni.edu", "erin@uni.edu"],
      viewers: ["dave@uni.edu", "frank@uni.edu"],
      commenterBranches: "all",
      commenterCommentLevel: "resolve",
      viewerHistory: false,
      viewerBranches: "main",
      collaboratorPermissions: {
        "CAROL@uni.edu": {
          branches: ["reviewer-pass"],
          canViewHistory: false,
          commentLevel: "own",
        },
        "erin@uni.edu": {
          branches: ["main", "draft-2"],
          commentLevel: "moderate",
        },
        "frank@uni.edu": {
          canViewHistory: true,
          branches: "all",
          // Viewers stay strictly read-only even if commentLevel were present
          commentLevel: "moderate",
        },
      },
    };

    // Bob inherits session-level commenter defaults (all branches + resolve level)
    const bobCustom = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo", {
        headers: { "Cf-Access-Jwt-Assertion": await makeJwt("bob@uni.edu") },
      }),
      customPolicy,
      config,
    );
    expect(bobCustom.ok).toBe(true);
    if (bobCustom.ok) {
      expect(bobCustom.actor.capabilities.allowedBranches).toBe("all");
      expect(bobCustom.actor.capabilities.canViewAllBranches).toBe(true);
      expect(bobCustom.actor.capabilities.canViewHistory).toBe(true);
      expect(bobCustom.actor.capabilities.commentLevel).toBe("resolve");
      expect(bobCustom.actor.capabilities.canResolveAnyComment).toBe(true);
      expect(bobCustom.actor.capabilities.canDeleteAnyComment).toBe(false);
    }

    // Carol gets her case-insensitive override: single named branch, no history, own comments
    const carolCustom = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo", {
        headers: { "Cf-Access-Jwt-Assertion": await makeJwt("carol@uni.edu") },
      }),
      customPolicy,
      config,
    );
    expect(carolCustom.ok).toBe(true);
    if (carolCustom.ok) {
      expect(carolCustom.actor.capabilities.canViewHistory).toBe(false);
      expect(carolCustom.actor.capabilities.allowedBranches).toEqual(["reviewer-pass"]);
      expect(carolCustom.actor.capabilities.commentLevel).toBe("own");
      expect(isBranchAllowedForCapabilities("main", carolCustom.actor.capabilities)).toBe(false);
      expect(isBranchAllowedForCapabilities("reviewer-pass", carolCustom.actor.capabilities)).toBe(
        true,
      );
      expect(
        defaultBranchForCapabilities(carolCustom.actor.capabilities, ["main", "reviewer-pass"]),
      ).toBe("reviewer-pass");
    }

    // Erin gets named branches (main + draft-2) + moderate comment actions
    const erinCustom = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo", {
        headers: { "Cf-Access-Jwt-Assertion": await makeJwt("erin@uni.edu") },
      }),
      customPolicy,
      config,
    );
    expect(erinCustom.ok).toBe(true);
    if (erinCustom.ok) {
      expect(erinCustom.actor.capabilities.allowedBranches).toEqual(["main", "draft-2"]);
      expect(erinCustom.actor.capabilities.commentLevel).toBe("moderate");
      expect(erinCustom.actor.capabilities.canDeleteAnyComment).toBe(true);
      expect(isBranchAllowedForCapabilities("draft-2", erinCustom.actor.capabilities)).toBe(true);
      expect(isBranchAllowedForCapabilities("secret-branch", erinCustom.actor.capabilities)).toBe(
        false,
      );
    }

    // Frank (viewer) gets history + all branches via override, while remaining strictly read-only
    const frankCustom = await authenticateSessionRequest(
      new Request("https://prozen.example.com/s/demo", {
        headers: { "Cf-Access-Jwt-Assertion": await makeJwt("frank@uni.edu") },
      }),
      customPolicy,
      config,
    );
    expect(frankCustom.ok).toBe(true);
    if (frankCustom.ok) {
      expect(frankCustom.actor.role).toBe("viewer");
      expect(frankCustom.actor.capabilities.canViewHistory).toBe(true);
      expect(frankCustom.actor.capabilities.allowedBranches).toBe("all");
      expect(frankCustom.actor.capabilities.canComment).toBe(false);
      expect(frankCustom.actor.capabilities.commentLevel).toBe("none");
    }
  });
});
