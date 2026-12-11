import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

/**
 * Provider-agnostic default relay connection profile saved at
 * `~/.config/prozen/relay.json` (mode 0600) so `prozen publish`, `pull`, `log`,
 * and `revoke` work cleanly across Cloudflare Workers, Fly.io, Docker, or any
 * self-hosted server without repeating flags or shell exports.
 */

export interface SavedCloudflareDeployConfig {
  workerName?: string;
  bucketName?: string;
  customDomain?: string;
  workersDev?: boolean;
  cfAccessTeamDomain?: string;
  cfAccessAud?: string;
  oidcIssuer?: string;
  oidcJwksUri?: string;
  oidcAud?: string;
}

export interface RelayProfileConfig {
  version: 1;
  relayUrl: string;
  hostToken: string;
  hostEmail?: string;
  /** Optional provider/proxy headers sent on host admin requests (e.g. CF-Access-Client-Id/Secret) */
  headers?: Record<string, string>;
  /** Optional provider label (e.g. "cloudflare", "self-hosted", "docker") */
  provider?: string;
  /** Saved provider deploy settings so re-running `prozen relay deploy` preserves domain & auth config */
  deployConfig?: SavedCloudflareDeployConfig;
  updatedAt: string;
}

export interface RelayOverrideInput {
  relayUrl?: string;
  hostToken?: string;
  hostEmail?: string;
  headers?: Record<string, string>;
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
}

export interface ResolvedRelayConnection {
  relayUrl: string;
  hostToken: string;
  hostEmail?: string;
  headers: Record<string, string>;
  provider?: string;
}

export function getProzenConfigDir(configDir?: string): string {
  return resolve(
    configDir ||
      process.env.PROZEN_CONFIG_DIR ||
      join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "prozen"),
  );
}

export function getRelayConfigPath(configDir?: string): string {
  return join(getProzenConfigDir(configDir), "relay.json");
}

export function normalizeRelayUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

export function generateRelayToken(byteCount = 32): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function maskSecret(value: string): string {
  if (!value) return "(unset)";
  if (value.length <= 8) return "****";
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

export function parseHeaderSpec(spec: string): [string, string] {
  const idx = spec.indexOf(":");
  if (idx <= 0) {
    throw new Error(`Invalid --header format "${spec}" (expected "Header-Name: value")`);
  }
  const name = spec.slice(0, idx).trim();
  const value = spec.slice(idx + 1).trim();
  if (!name || !value) {
    throw new Error(`Invalid --header format "${spec}" (header name and value must be non-empty)`);
  }
  return [name, value];
}

export function readRelayConfig(configDir?: string): RelayProfileConfig | null {
  const cfgPath = getRelayConfigPath(configDir);
  if (!existsSync(cfgPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(cfgPath, "utf8")) as Partial<RelayProfileConfig>;
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.relayUrl !== "string" && typeof raw.hostToken !== "string") return null;
    return {
      version: 1,
      relayUrl: typeof raw.relayUrl === "string" ? normalizeRelayUrl(raw.relayUrl) : "",
      hostToken: typeof raw.hostToken === "string" ? raw.hostToken : "",
      hostEmail: typeof raw.hostEmail === "string" && raw.hostEmail.trim() ? raw.hostEmail.trim() : undefined,
      headers:
        raw.headers && typeof raw.headers === "object" && !Array.isArray(raw.headers)
          ? Object.fromEntries(
              Object.entries(raw.headers).filter(
                (pair): pair is [string, string] =>
                  typeof pair[0] === "string" && typeof pair[1] === "string",
              ),
            )
          : undefined,
      provider: typeof raw.provider === "string" ? raw.provider : undefined,
      deployConfig:
        raw.deployConfig && typeof raw.deployConfig === "object" && !Array.isArray(raw.deployConfig)
          ? (raw.deployConfig as SavedCloudflareDeployConfig)
          : undefined,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveRelayConfig(
  patch: Partial<Omit<RelayProfileConfig, "version" | "updatedAt">> & {
    replaceHeaders?: boolean;
  },
  configDir?: string,
): RelayProfileConfig {
  const existing = readRelayConfig(configDir);
  const mergedHeaders: Record<string, string> = patch.replaceHeaders
    ? { ...(patch.headers ?? {}) }
    : { ...(existing?.headers ?? {}), ...(patch.headers ?? {}) };

  const mergedDeployConfig: SavedCloudflareDeployConfig | undefined =
    patch.deployConfig !== undefined
      ? { ...(existing?.deployConfig ?? {}), ...patch.deployConfig }
      : existing?.deployConfig;

  const next: RelayProfileConfig = {
    version: 1,
    relayUrl:
      patch.relayUrl !== undefined
        ? normalizeRelayUrl(patch.relayUrl)
        : existing?.relayUrl ?? "",
    hostToken: patch.hostToken !== undefined ? patch.hostToken : existing?.hostToken ?? "",
    hostEmail: patch.hostEmail !== undefined ? patch.hostEmail || undefined : existing?.hostEmail,
    headers: Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined,
    provider: patch.provider !== undefined ? patch.provider || undefined : existing?.provider,
    deployConfig:
      mergedDeployConfig && Object.keys(mergedDeployConfig).length > 0
        ? mergedDeployConfig
        : undefined,
    updatedAt: new Date().toISOString(),
  };

  const cfgPath = getRelayConfigPath(configDir);
  mkdirSync(dirname(cfgPath), { recursive: true });
  const tmpPath = `${cfgPath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on non-POSIX platforms
  }
  renameSync(tmpPath, cfgPath);
  return next;
}

export function clearRelayConfig(configDir?: string): boolean {
  const cfgPath = getRelayConfigPath(configDir);
  if (!existsSync(cfgPath)) return false;
  unlinkSync(cfgPath);
  return true;
}

/**
 * Merge relay settings with clear precedence:
 *   explicit CLI overrides > environment variables > saved `~/.config/prozen/relay.json`
 */
export function resolveEffectiveRelayConnection(
  overrides?: RelayOverrideInput,
  configDir?: string,
  env: Record<string, string | undefined> = process.env,
): ResolvedRelayConnection {
  const saved = readRelayConfig(configDir);

  const relayUrl = normalizeRelayUrl(
    overrides?.relayUrl || env.PROZEN_RELAY_URL || saved?.relayUrl || "",
  );
  const hostToken = overrides?.hostToken || env.PROZEN_RELAY_TOKEN || saved?.hostToken || "";
  const hostEmail =
    overrides?.hostEmail || env.PROZEN_HOST_EMAIL || saved?.hostEmail || undefined;

  const headers: Record<string, string> = {
    ...(saved?.headers ?? {}),
  };

  const envCfId = env.CF_ACCESS_CLIENT_ID;
  const envCfSecret = env.CF_ACCESS_CLIENT_SECRET;
  if (envCfId && envCfSecret) {
    headers["CF-Access-Client-Id"] = envCfId;
    headers["CF-Access-Client-Secret"] = envCfSecret;
  }

  if (overrides?.headers) {
    for (const [k, v] of Object.entries(overrides.headers)) {
      headers[k] = v;
    }
  }
  if (overrides?.cfAccessClientId && overrides?.cfAccessClientSecret) {
    headers["CF-Access-Client-Id"] = overrides.cfAccessClientId;
    headers["CF-Access-Client-Secret"] = overrides.cfAccessClientSecret;
  }

  return {
    relayUrl,
    hostToken,
    hostEmail,
    headers,
    provider: saved?.provider,
  };
}
