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

export type RelaySecretsMode = "json" | "env-file" | "age" | "exec" | "env";

export interface RelaySecretsConfig {
  mode: RelaySecretsMode;
  /** Path to `.env` (for `env-file` or `exec` template) or `.env.age` (for `age`) */
  file?: string;
  /** Optional path to `age` private identity keyfile (`age -d -i <file>`) */
  ageIdentity?: string;
  /** Optional `age` recipients (public keys `age1...` or recipient file paths) used to encrypt updates */
  ageRecipients?: string[];
  /** Wrapper CLI command prefix for `exec` mode (e.g. `["pass-cli", "run", "--env-file", "...", "--"]`) */
  command?: string[];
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
  /** Optional secrets storage/injection backend (`json`, `env-file`, `age`, `exec`, `env`) */
  secrets?: RelaySecretsConfig;
  /** Saved provider deploy settings so re-running `prozen relay deploy` preserves domain & auth config */
  deployConfig?: SavedCloudflareDeployConfig;
  updatedAt: string;
}

export interface RelaySecretBundle {
  hostToken: string;
  headers: Record<string, string>;
}

export interface SecretCmdResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SecretCmdRunner = (
  cmd: string[],
  options?: { stdin?: string; inheritTty?: boolean },
) => SecretCmdResult;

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

export function getDefaultSecretsEnvPath(configDir?: string): string {
  return join(getProzenConfigDir(configDir), ".env");
}

export function getDefaultAgeSecretsPath(configDir?: string): string {
  return join(getProzenConfigDir(configDir), "secrets.env.age");
}

export function getDefaultPassCliEnvPath(configDir?: string): string {
  return join(getProzenConfigDir(configDir), "secrets.env");
}

function defaultSecretCmdRunner(
  cmd: string[],
  options: { stdin?: string; inheritTty?: boolean } = {},
): SecretCmdResult {
  const proc = Bun.spawnSync(cmd, {
    stdin:
      options.stdin !== undefined
        ? new TextEncoder().encode(options.stdin)
        : options.inheritTty
          ? "inherit"
          : "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

/**
 * Parse a standard `.env` file into key-value pairs (supports comments, `export `, and quoted strings).
 */
export function parseDotEnv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = withoutExport.indexOf("=");
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    let val = withoutExport.slice(eq + 1).trim();
    if (!key) continue;
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val
          .replace(/\\n/g, "\n")
          .replace(/\\r/g, "\r")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\");
      }
    }
    out[key] = val;
  }
  return out;
}

function formatDotEnvValue(val: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(val)) return val;
  const escaped = val
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r");
  return `"${escaped}"`;
}

export function serializeSecretsDotEnv(secrets: RelaySecretBundle): string {
  const lines: string[] = [
    "# Prozen Relay host secrets (mode 0600 — do not commit to git)",
  ];
  if (secrets.hostToken) {
    lines.push(`PROZEN_RELAY_TOKEN=${formatDotEnvValue(secrets.hostToken)}`);
  }
  const extraHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(secrets.headers ?? {})) {
    const lower = k.toLowerCase();
    if (lower === "cf-access-client-id") {
      lines.push(`CF_ACCESS_CLIENT_ID=${formatDotEnvValue(v)}`);
    } else if (lower === "cf-access-client-secret") {
      lines.push(`CF_ACCESS_CLIENT_SECRET=${formatDotEnvValue(v)}`);
    } else if (v) {
      extraHeaders[k] = v;
    }
  }
  if (Object.keys(extraHeaders).length > 0) {
    lines.push(`PROZEN_RELAY_HEADERS_JSON=${formatDotEnvValue(JSON.stringify(extraHeaders))}`);
  }
  lines.push("");
  return lines.join("\n");
}

function extractSecretsFromEnvMap(envMap: Record<string, string | undefined>): Partial<RelaySecretBundle> {
  const hostToken = envMap.PROZEN_RELAY_TOKEN?.trim() || undefined;
  const headers: Record<string, string> = {};
  if (envMap.PROZEN_RELAY_HEADERS_JSON) {
    try {
      const parsed = JSON.parse(envMap.PROZEN_RELAY_HEADERS_JSON) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && v) headers[k] = v;
        }
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  const cfId = envMap.CF_ACCESS_CLIENT_ID?.trim();
  const cfSecret = envMap.CF_ACCESS_CLIENT_SECRET?.trim();
  if (cfId && cfSecret) {
    headers["CF-Access-Client-Id"] = cfId;
    headers["CF-Access-Client-Secret"] = cfSecret;
  }
  return {
    hostToken,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
  };
}

function writePrivateFileAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on non-POSIX platforms
  }
  renameSync(tmpPath, filePath);
}

const ageDecryptedCache = new Map<string, { raw: string }>();

export function clearSecretsCache(): void {
  ageDecryptedCache.clear();
}

export function decryptAgeSecretsFile(
  filePath: string,
  options: { ageIdentity?: string; runCmd?: SecretCmdRunner } = {},
): Record<string, string> {
  if (!existsSync(filePath)) return {};
  const cacheKey = `${filePath}::${options.ageIdentity ?? ""}`;
  if (!options.runCmd && ageDecryptedCache.has(cacheKey)) {
    return parseDotEnv(ageDecryptedCache.get(cacheKey)!.raw);
  }
  const run = options.runCmd ?? defaultSecretCmdRunner;
  const cmd = ["age", "-d"];
  if (options.ageIdentity) {
    cmd.push("-i", options.ageIdentity);
  }
  cmd.push(filePath);

  const res = run(cmd, { inheritTty: !options.ageIdentity });
  if (res.exitCode !== 0) {
    throw new Error(
      `Failed to decrypt age secrets file "${filePath}" (${cmd.join(" ")}): ${res.stderr.trim() || `exit ${res.exitCode}`}`,
    );
  }
  if (!options.runCmd) {
    ageDecryptedCache.set(cacheKey, { raw: res.stdout });
  }
  return parseDotEnv(res.stdout);
}

export function encryptAgeSecretsFile(
  filePath: string,
  secrets: RelaySecretBundle,
  options: { ageRecipients?: string[]; passphrase?: boolean; runCmd?: SecretCmdRunner } = {},
): void {
  const run = options.runCmd ?? defaultSecretCmdRunner;
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const cmd = ["age", "-e"];
  const recipients = (options.ageRecipients ?? []).map((r) => r.trim()).filter(Boolean);
  if (recipients.length > 0) {
    for (const r of recipients) {
      if (existsSync(r)) {
        cmd.push("-R", r);
      } else {
        cmd.push("-r", r);
      }
    }
  } else if (options.passphrase) {
    cmd.push("-p");
  } else {
    throw new Error(
      "age encryption requires at least one --recipient <age1...|recipients-file> (or pass --passphrase).",
    );
  }
  cmd.push("-o", tmpPath);

  const payload = serializeSecretsDotEnv(secrets);
  const res = run(cmd, { stdin: payload });
  if (res.exitCode !== 0) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    throw new Error(
      `Failed to encrypt secrets with age (${cmd.join(" ")}): ${res.stderr.trim() || `exit ${res.exitCode}`}`,
    );
  }
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort
  }
  renameSync(tmpPath, filePath);
  clearSecretsCache();
}

export function buildPassCliEnvTemplate(options: {
  vault: string;
  item: string;
  includeCfAccess?: boolean;
}): string {
  const vault = options.vault.trim();
  const item = options.item.trim();
  const lines = [
    "# Proton Pass CLI (`pass-cli run`) secret references for Prozen Relay",
    "# Safe to keep on disk: contains pass:// URIs only, zero plaintext secrets.",
    "# Tip: On large vaults, replace vault/item names with Share ID and Item ID for much faster lookups",
    "# (`pass-cli vault list --output json` and `pass-cli item list --share-id <SHARE_ID> --output json`).",
    `PROZEN_RELAY_TOKEN=pass://${vault}/${item}/host_token`,
  ];
  if (options.includeCfAccess !== false) {
    lines.push(`CF_ACCESS_CLIENT_ID=pass://${vault}/${item}/cf_client_id`);
    lines.push(`CF_ACCESS_CLIENT_SECRET=pass://${vault}/${item}/cf_client_secret`);
  }
  lines.push("");
  return lines.join("\n");
}

function normalizeSecretsConfig(raw: unknown): RelaySecretsConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  if (
    mode !== "json" &&
    mode !== "env-file" &&
    mode !== "age" &&
    mode !== "exec" &&
    mode !== "env"
  ) {
    return undefined;
  }
  return {
    mode,
    file: typeof obj.file === "string" && obj.file.trim() ? obj.file.trim() : undefined,
    ageIdentity:
      typeof obj.ageIdentity === "string" && obj.ageIdentity.trim()
        ? obj.ageIdentity.trim()
        : undefined,
    ageRecipients: Array.isArray(obj.ageRecipients)
      ? obj.ageRecipients.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      : undefined,
    command: Array.isArray(obj.command)
      ? obj.command.filter((v): v is string => typeof v === "string" && v.length > 0)
      : undefined,
  };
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
      secrets: normalizeSecretsConfig(raw.secrets),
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
    runCmd?: SecretCmdRunner;
  },
  configDir?: string,
): RelayProfileConfig {
  const existing = readRelayConfig(configDir);
  const effectiveSecretsCfg =
    patch.secrets !== undefined ? patch.secrets : existing?.secrets;
  const secretsMode: RelaySecretsMode = effectiveSecretsCfg?.mode ?? "json";

  const mergedDeployConfig: SavedCloudflareDeployConfig | undefined =
    patch.deployConfig !== undefined
      ? { ...(existing?.deployConfig ?? {}), ...patch.deployConfig }
      : existing?.deployConfig;

  const hasSecretPatch =
    patch.hostToken !== undefined || patch.headers !== undefined || Boolean(patch.replaceHeaders);

  let jsonHostToken = patch.hostToken !== undefined ? patch.hostToken : existing?.hostToken ?? "";
  let jsonHeaders: Record<string, string> = patch.replaceHeaders
    ? { ...(patch.headers ?? {}) }
    : { ...(existing?.headers ?? {}), ...(patch.headers ?? {}) };

  if (secretsMode === "env-file") {
    const envFile = effectiveSecretsCfg?.file || getDefaultSecretsEnvPath(configDir);
    if (hasSecretPatch) {
      const existingEnv = existsSync(envFile)
        ? extractSecretsFromEnvMap(parseDotEnv(readFileSync(envFile, "utf8")))
        : {};
      const nextToken =
        patch.hostToken !== undefined
          ? patch.hostToken
          : existingEnv.hostToken || existing?.hostToken || "";
      const nextHeaders = patch.replaceHeaders
        ? { ...(patch.headers ?? {}) }
        : { ...(existingEnv.headers ?? {}), ...(existing?.headers ?? {}), ...(patch.headers ?? {}) };
      writePrivateFileAtomic(envFile, serializeSecretsDotEnv({ hostToken: nextToken, headers: nextHeaders }));
    }
    jsonHostToken = "";
    jsonHeaders = {};
  } else if (secretsMode === "age") {
    const ageFile = effectiveSecretsCfg?.file || getDefaultAgeSecretsPath(configDir);
    if (hasSecretPatch && effectiveSecretsCfg?.ageRecipients && effectiveSecretsCfg.ageRecipients.length > 0) {
      let existingAge: Partial<RelaySecretBundle> = {};
      if (existsSync(ageFile)) {
        try {
          existingAge = extractSecretsFromEnvMap(
            decryptAgeSecretsFile(ageFile, {
              ageIdentity: effectiveSecretsCfg.ageIdentity,
              runCmd: patch.runCmd,
            }),
          );
        } catch {
          // If old file cannot be decrypted during overwrite, proceed with newly supplied secrets
        }
      }
      const nextToken =
        patch.hostToken !== undefined
          ? patch.hostToken
          : existingAge.hostToken || existing?.hostToken || "";
      const nextHeaders = patch.replaceHeaders
        ? { ...(patch.headers ?? {}) }
        : { ...(existingAge.headers ?? {}), ...(existing?.headers ?? {}), ...(patch.headers ?? {}) };
      encryptAgeSecretsFile(
        ageFile,
        { hostToken: nextToken, headers: nextHeaders },
        { ageRecipients: effectiveSecretsCfg.ageRecipients, runCmd: patch.runCmd },
      );
    }
    jsonHostToken = "";
    jsonHeaders = {};
  } else if (secretsMode === "exec" || secretsMode === "env") {
    // External secret manager / env-only mode: NEVER persist plaintext secrets in relay.json!
    jsonHostToken = "";
    jsonHeaders = {};
  }

  const next: RelayProfileConfig = {
    version: 1,
    relayUrl:
      patch.relayUrl !== undefined
        ? normalizeRelayUrl(patch.relayUrl)
        : existing?.relayUrl ?? "",
    hostToken: jsonHostToken,
    hostEmail: patch.hostEmail !== undefined ? patch.hostEmail || undefined : existing?.hostEmail,
    headers: Object.keys(jsonHeaders).length > 0 ? jsonHeaders : undefined,
    provider: patch.provider !== undefined ? patch.provider || undefined : existing?.provider,
    secrets: effectiveSecretsCfg,
    deployConfig:
      mergedDeployConfig && Object.keys(mergedDeployConfig).length > 0
        ? mergedDeployConfig
        : undefined,
    updatedAt: new Date().toISOString(),
  };

  const cfgPath = getRelayConfigPath(configDir);
  writePrivateFileAtomic(cfgPath, JSON.stringify(next, null, 2) + "\n");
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
 *   explicit CLI overrides > environment variables > configured secret backend (.env / age) > saved `~/.config/prozen/relay.json`
 */
export function resolveEffectiveRelayConnection(
  overrides?: RelayOverrideInput,
  configDir?: string,
  env: Record<string, string | undefined> = process.env,
  runCmd?: SecretCmdRunner,
): ResolvedRelayConnection {
  const saved = readRelayConfig(configDir);

  const relayUrl = normalizeRelayUrl(
    overrides?.relayUrl || env.PROZEN_RELAY_URL || saved?.relayUrl || "",
  );
  const hostEmail =
    overrides?.hostEmail || env.PROZEN_HOST_EMAIL || saved?.hostEmail || undefined;

  let backendSecrets: Partial<RelaySecretBundle> = {};
  const mode = saved?.secrets?.mode ?? "json";
  const alreadyHasEnvToken = Boolean(overrides?.hostToken || env.PROZEN_RELAY_TOKEN);
  const alreadyHasEnvCf = Boolean(
    (overrides?.cfAccessClientId && overrides?.cfAccessClientSecret) ||
      (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET),
  );

  if (mode === "env-file") {
    const envPath = saved?.secrets?.file || getDefaultSecretsEnvPath(configDir);
    if (existsSync(envPath)) {
      backendSecrets = extractSecretsFromEnvMap(parseDotEnv(readFileSync(envPath, "utf8")));
    }
  } else if (mode === "age") {
    const agePath = saved?.secrets?.file || getDefaultAgeSecretsPath(configDir);
    // Avoid spawning `age -d` if secrets were already injected via env/CLI overrides
    const needAge = !alreadyHasEnvToken || (!alreadyHasEnvCf && Boolean(saved?.deployConfig?.cfAccessAud));
    if (needAge && existsSync(agePath)) {
      backendSecrets = extractSecretsFromEnvMap(
        decryptAgeSecretsFile(agePath, { ageIdentity: saved?.secrets?.ageIdentity, runCmd }),
      );
    }
  } else if (mode === "json" && !saved?.hostToken) {
    // Seamless fallback: if `~/.config/prozen/.env` exists and relay.json has no token, read it!
    const fallbackEnvPath = getDefaultSecretsEnvPath(configDir);
    if (existsSync(fallbackEnvPath)) {
      backendSecrets = extractSecretsFromEnvMap(parseDotEnv(readFileSync(fallbackEnvPath, "utf8")));
    }
  }

  const hostToken =
    overrides?.hostToken ||
    env.PROZEN_RELAY_TOKEN ||
    backendSecrets.hostToken ||
    saved?.hostToken ||
    "";

  const headers: Record<string, string> = {
    ...(saved?.headers ?? {}),
    ...(backendSecrets.headers ?? {}),
  };

  if (env.PROZEN_RELAY_HEADERS_JSON) {
    const parsedEnv = extractSecretsFromEnvMap({
      PROZEN_RELAY_HEADERS_JSON: env.PROZEN_RELAY_HEADERS_JSON,
    });
    Object.assign(headers, parsedEnv.headers ?? {});
  }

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

export interface MigrateRelaySecretsOptions {
  targetMode: RelaySecretsMode | "pass-cli";
  /** Destination file path (`.env`, `secrets.env.age`, or `secrets.env` template) */
  file?: string;
  /** `age` recipients (`age1...` or recipient file paths) */
  ageRecipients?: string[];
  /** `age` private identity keyfile (`-i`) */
  ageIdentity?: string;
  /** Encrypt with interactive passphrase (`age -p`) instead of recipients */
  passphrase?: boolean;
  /** Wrapper command for `exec` mode */
  command?: string[];
  /** Proton Pass vault name (for `pass-cli` preset, default `"Personal"`) */
  passVault?: string;
  /** Proton Pass item title (for `pass-cli` preset, default `"Prozen Relay"`) */
  passItem?: string;
  /** Confirm scrubbing existing plaintext secrets when migrating to external vault (`pass-cli`/`exec`/`env`) */
  yes?: boolean;
  configDir?: string;
  env?: Record<string, string | undefined>;
  runCmd?: SecretCmdRunner;
}

export interface MigrateRelaySecretsResult {
  mode: RelaySecretsMode;
  preset?: "pass-cli";
  file?: string;
  command?: string[];
  /** True when migrating existing secrets to an external vault and `--yes` was omitted to avoid data loss */
  pendingConfirmation: boolean;
  hadExistingSecrets: boolean;
  /** Current secret values (returned so caller can show them on `--show-secrets` before scrubbing) */
  secrets: RelaySecretBundle;
  scrubbedJson: boolean;
  removedOldPlaintextEnv: boolean;
  templateWritten?: string;
}

/**
 * Configure or migrate relay secret storage (`json`, `env-file`, `age`, `pass-cli`, `exec`, or `env`).
 * Works both BEFORE initial deploy (sets up the backend so `prozen relay deploy` writes straight to it)
 * and AFTER initial deploy (migrates existing secrets out of plaintext `relay.json`).
 */
export function migrateRelaySecrets(
  options: MigrateRelaySecretsOptions,
): MigrateRelaySecretsResult {
  const existing = readRelayConfig(options.configDir);
  const resolved = resolveEffectiveRelayConnection(
    undefined,
    options.configDir,
    options.env,
    options.runCmd,
  );
  const bundle: RelaySecretBundle = {
    hostToken: resolved.hostToken,
    headers: { ...resolved.headers },
  };
  const hadExistingSecrets = Boolean(
    bundle.hostToken || Object.keys(bundle.headers).length > 0,
  );
  const prevEnvFile =
    existing?.secrets?.mode === "env-file"
      ? existing.secrets.file || getDefaultSecretsEnvPath(options.configDir)
      : null;

  const cleanupOldEnvFile = (newFile?: string): boolean => {
    if (!prevEnvFile || prevEnvFile === newFile) return false;
    if (!existsSync(prevEnvFile)) return false;
    try {
      unlinkSync(prevEnvFile);
      return true;
    } catch {
      return false;
    }
  };

  if (options.targetMode === "env-file") {
    const targetFile = resolve(options.file || getDefaultSecretsEnvPath(options.configDir));
    if (hadExistingSecrets) {
      writePrivateFileAtomic(targetFile, serializeSecretsDotEnv(bundle));
    }
    saveRelayConfig(
      {
        secrets: { mode: "env-file", file: targetFile },
      },
      options.configDir,
    );
    const removedOld = cleanupOldEnvFile(targetFile);
    return {
      mode: "env-file",
      file: targetFile,
      pendingConfirmation: false,
      hadExistingSecrets,
      secrets: bundle,
      scrubbedJson: Boolean(existing?.hostToken || existing?.headers),
      removedOldPlaintextEnv: removedOld,
    };
  }

  if (options.targetMode === "age") {
    const targetFile = resolve(options.file || getDefaultAgeSecretsPath(options.configDir));
    const recipients = (options.ageRecipients ?? []).map((r) => r.trim()).filter(Boolean);
    if (recipients.length === 0 && !options.passphrase) {
      throw new Error(
        "age mode requires at least one --recipient <age1...|recipients-file> (or pass --passphrase).",
      );
    }
    if (hadExistingSecrets) {
      encryptAgeSecretsFile(targetFile, bundle, {
        ageRecipients: recipients,
        passphrase: options.passphrase,
        runCmd: options.runCmd,
      });
    }
    saveRelayConfig(
      {
        secrets: {
          mode: "age",
          file: targetFile,
          ageIdentity: options.ageIdentity ? resolve(options.ageIdentity) : undefined,
          ageRecipients: recipients.length > 0 ? recipients : undefined,
        },
      },
      options.configDir,
    );
    const removedOld = cleanupOldEnvFile(targetFile);
    return {
      mode: "age",
      file: targetFile,
      pendingConfirmation: false,
      hadExistingSecrets,
      secrets: bundle,
      scrubbedJson: Boolean(existing?.hostToken || existing?.headers),
      removedOldPlaintextEnv: removedOld,
    };
  }

  if (options.targetMode === "pass-cli" || options.targetMode === "exec") {
    const isPassCli = options.targetMode === "pass-cli";
    const envTemplatePath =
      isPassCli || options.file
        ? resolve(options.file || getDefaultPassCliEnvPath(options.configDir))
        : undefined;

    let templateWritten: string | undefined;
    if (isPassCli && envTemplatePath) {
      const hasCf =
        !hadExistingSecrets ||
        Boolean(bundle.headers["CF-Access-Client-Id"] || existing?.deployConfig?.cfAccessAud);
      writePrivateFileAtomic(
        envTemplatePath,
        buildPassCliEnvTemplate({
          vault: options.passVault || "Personal",
          item: options.passItem || "Prozen Relay",
          includeCfAccess: hasCf,
        }),
      );
      templateWritten = envTemplatePath;
    }

    const command =
      options.command && options.command.length > 0
        ? options.command
        : isPassCli
          ? ["pass-cli", "run", "--env-file", envTemplatePath!, "--"]
          : [];
    if (command.length === 0) {
      throw new Error(
        'exec mode requires --cmd "<wrapper command>", e.g. --cmd "pass-cli run --env-file ~/.config/prozen/secrets.env --"',
      );
    }

    const hasPlaintextOnDisk = Boolean(
      existing?.hostToken ||
        (existing?.headers && Object.keys(existing.headers).length > 0) ||
        (prevEnvFile && existsSync(prevEnvFile)),
    );
    if (hasPlaintextOnDisk && !options.yes) {
      return {
        mode: "exec",
        preset: isPassCli ? "pass-cli" : undefined,
        file: envTemplatePath,
        command,
        pendingConfirmation: true,
        hadExistingSecrets,
        secrets: bundle,
        scrubbedJson: false,
        removedOldPlaintextEnv: false,
        templateWritten,
      };
    }

    saveRelayConfig(
      {
        secrets: {
          mode: "exec",
          file: envTemplatePath,
          command,
        },
      },
      options.configDir,
    );
    const removedOld = cleanupOldEnvFile(envTemplatePath);
    return {
      mode: "exec",
      preset: isPassCli ? "pass-cli" : undefined,
      file: envTemplatePath,
      command,
      pendingConfirmation: false,
      hadExistingSecrets,
      secrets: bundle,
      scrubbedJson: Boolean(existing?.hostToken || existing?.headers),
      removedOldPlaintextEnv: removedOld,
      templateWritten,
    };
  }

  if (options.targetMode === "env") {
    const hasPlaintextOnDisk = Boolean(
      existing?.hostToken ||
        (existing?.headers && Object.keys(existing.headers).length > 0) ||
        (prevEnvFile && existsSync(prevEnvFile)),
    );
    if (hasPlaintextOnDisk && !options.yes) {
      return {
        mode: "env",
        pendingConfirmation: true,
        hadExistingSecrets,
        secrets: bundle,
        scrubbedJson: false,
        removedOldPlaintextEnv: false,
      };
    }
    saveRelayConfig({ secrets: { mode: "env" } }, options.configDir);
    const removedOld = cleanupOldEnvFile();
    return {
      mode: "env",
      pendingConfirmation: false,
      hadExistingSecrets,
      secrets: bundle,
      scrubbedJson: Boolean(existing?.hostToken || existing?.headers),
      removedOldPlaintextEnv: removedOld,
    };
  }

  // `json`: migrate back into relay.json (mode 0600)
  saveRelayConfig(
    {
      hostToken: bundle.hostToken,
      headers: bundle.headers,
      replaceHeaders: true,
      secrets: { mode: "json" },
    },
    options.configDir,
  );
  const removedOld = cleanupOldEnvFile();
  return {
    mode: "json",
    pendingConfirmation: false,
    hadExistingSecrets,
    secrets: bundle,
    scrubbedJson: false,
    removedOldPlaintextEnv: removedOld,
  };
}
