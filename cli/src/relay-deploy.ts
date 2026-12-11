import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { EMBEDDED_WORKER_SOURCE, getBundledAssets, getEmbeddedKatexFontNames } from "./assets.ts";
import {
  clearRelayConfig,
  generateRelayToken,
  readRelayConfig,
  resolveEffectiveRelayConnection,
  saveRelayConfig,
  type RelayOverrideInput,
  type RelaySecretsConfig,
  type RelaySecretsMode,
  type SecretCmdRunner,
} from "./relay-config.ts";
import { removePublishedSessionsByRelayUrl } from "./relay-client.ts";
import type { BundledAssets } from "./server.ts";

/**
 * Provider deploy & export adapters embedded directly in the standalone `prozen` binary
 * (no cloned git repository required!):
 *
 * - `prozen relay deploy cloudflare`: materializes the embedded Worker shell (`worker.mjs`),
 *   synthesizes `worker-assets.mjs` from `prozen`'s already-embedded client/KaTeX assets,
 *   generates `wrangler.toml`, and delegates R2 creation, deploy, and secret upload to
 *   Cloudflare's official CLI (`wrangler` or `cf`).
 * - `prozen relay export cloudflare`: writes the exact same deployment bundle to a directory
 *   for manual inspection, GitOps, or CI deployment.
 * - `prozen relay export docker`: writes a self-hosted `Dockerfile`, `docker-compose.yml`,
 *   `Caddyfile`, and `.env.example` running `prozen relay serve` with local disk or any
 *   S3-compatible object store (AWS S3, Backblaze B2, Tigris, R2, MinIO).
 */

export interface CloudflareDeployOptions {
  workerName?: string;
  bucketName?: string;
  compatibilityDate?: string;
  customDomain?: string;
  workersDev?: boolean;
  hostEmail?: string;
  cfAccessTeamDomain?: string;
  cfAccessAud?: string;
  oidcIssuer?: string;
  oidcJwksUri?: string;
  oidcAud?: string;
  /** Optional Cloudflare Access Service Token headers to save into `~/.config/prozen/relay.json` */
  cfAccessClientId?: string;
  cfAccessClientSecret?: string;
  /** Explicit host admin secret (reuses saved relay.json token or generates a strong random one if omitted) */
  hostToken?: string;
  /** Skip creating R2 bucket (if already created) */
  skipBucket?: boolean;
  /** Skip uploading PROZEN_HOST_SECRET */
  skipSecret?: boolean;
  /** Optional secret storage backend override (`env-file`, `age`, `exec`, `env`, `json`) */
  secrets?: RelaySecretsConfig;
  /** Optional injectable runner for age encryption during deploy */
  secretRunCmd?: SecretCmdRunner;
  /** Keep materialized files in this directory instead of an ephemeral temp dir */
  outDir?: string;
  /** CLI command prefix override, e.g. `["wrangler"]`, `["cf"]`, `["npx", "wrangler"]` */
  cliCmd?: string[];
  configDir?: string;
  onLog?: (line: string) => void;
  /** Injectable command runner (for deterministic unit tests) */
  runCmd?: CommandRunner;
}

export interface CommandRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  cmd: string[],
  options: { cwd: string; stdin?: string },
) => CommandRunResult;

export interface CloudflareDeployResult {
  workerName: string;
  bucketName: string;
  relayUrl: string;
  hostToken: string;
  generatedNewToken: boolean;
  secretsMode: RelaySecretsMode;
  outDir?: string;
}

export interface CloudflareDestroyOptions {
  workerName?: string;
  bucketName?: string;
  /** Must be true to execute destructive actions; when false, returns a dry-run plan. */
  yes?: boolean;
  /** Delete the Worker (stop serving) without emptying or deleting the R2 bucket. */
  keepBucket?: boolean;
  /** Keep local `~/.config/prozen/relay.json` and `published.json` entries intact. */
  keepConfig?: boolean;
  /** Optional connection overrides used when purging R2 objects via `DELETE /admin/assets`. */
  relay?: RelayOverrideInput;
  /** CLI command prefix override, e.g. `["wrangler"]`, `["cf"]`, `["npx", "wrangler"]`. */
  cliCmd?: string[];
  configDir?: string;
  onLog?: (line: string) => void;
  /** Injectable command runner (for deterministic unit tests). */
  runCmd?: CommandRunner;
  /** Injectable fetch implementation (for deterministic unit tests). */
  fetchFn?: typeof fetch;
}

export interface CloudflareDestroyResult {
  dryRun: boolean;
  workerName: string;
  bucketName: string;
  relayUrl: string;
  purgedObjects: number;
  workerDeleted: boolean;
  workerAlreadyMissing?: boolean;
  bucketDeleted: boolean;
  bucketAlreadyMissing?: boolean;
  bucketWarning?: string;
  configCleared: boolean;
  removedPublishedSessions: number;
}

export interface DockerExportOptions {
  outDir: string;
  domain?: string;
  port?: number;
  prozenVersion?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function tomlString(val: string): string {
  return JSON.stringify(val);
}

/**
 * Synthesize `worker-assets.mjs` directly from the binary's already-embedded client JS,
 * CSS, and KaTeX fonts so zero duplicate asset bytes need to be stored in `prozen`.
 */
export function synthesizeWorkerAssetsModule(
  assets: BundledAssets = getBundledAssets(),
  fontNames: string[] = getEmbeddedKatexFontNames(),
): string {
  const fontLines: string[] = [];
  for (const name of fontNames) {
    const bytes = assets.getKatexFont(name);
    if (!bytes) continue;
    fontLines.push(`  ${JSON.stringify(name)}: ${JSON.stringify(bytesToBase64(bytes))},`);
  }

  return [
    "// Auto-generated by `prozen relay` from embedded client assets.",
    `export const WORKER_CLIENT_JS = ${JSON.stringify(assets.clientJs)};`,
    `export const WORKER_CLIENT_CSS = ${JSON.stringify(assets.clientCss)};`,
    `export const WORKER_KATEX_CSS = ${JSON.stringify(assets.katexCss)};`,
    "export const WORKER_KATEX_FONTS_BASE64 = {",
    ...fontLines,
    "};",
    "",
  ].join("\n");
}

export function renderWranglerToml(options: {
  workerName: string;
  bucketName: string;
  compatibilityDate?: string;
  customDomain?: string;
  workersDev?: boolean;
  hostEmail?: string;
  cfAccessTeamDomain?: string;
  cfAccessAud?: string;
  oidcIssuer?: string;
  oidcJwksUri?: string;
  oidcAud?: string;
}): string {
  const lines: string[] = [
    `name = ${tomlString(options.workerName)}`,
    `main = "worker.mjs"`,
    `compatibility_date = ${tomlString(options.compatibilityDate || "2025-10-01")}`,
  ];

  if (options.workersDev === false) {
    lines.push("workers_dev = false");
  }
  if (options.customDomain) {
    lines.push(
      `routes = [{ pattern = ${tomlString(options.customDomain)}, custom_domain = true }]`,
    );
  }

  lines.push(
    "",
    "[durable_objects]",
    "bindings = [",
    `  { name = "PROZEN_SESSIONS", class_name = "ProzenSessionDO" }`,
    "]",
    "",
    "[[migrations]]",
    `tag = "v1"`,
    `new_sqlite_classes = ["ProzenSessionDO"]`,
    "",
    "[[r2_buckets]]",
    `binding = "ASSETS_BUCKET"`,
    `bucket_name = ${tomlString(options.bucketName)}`,
  );

  const vars: Array<[string, string]> = [];
  if (options.hostEmail) vars.push(["PROZEN_HOST_EMAIL", options.hostEmail]);
  if (options.cfAccessTeamDomain) vars.push(["CF_ACCESS_TEAM_DOMAIN", options.cfAccessTeamDomain]);
  if (options.cfAccessAud) vars.push(["CF_ACCESS_AUD", options.cfAccessAud]);
  if (options.oidcIssuer) vars.push(["PROZEN_OIDC_ISSUER", options.oidcIssuer]);
  if (options.oidcJwksUri) vars.push(["PROZEN_OIDC_JWKS_URI", options.oidcJwksUri]);
  if (options.oidcAud) vars.push(["PROZEN_OIDC_AUD", options.oidcAud]);

  if (vars.length > 0) {
    lines.push("", "[vars]");
    for (const [k, v] of vars) {
      lines.push(`${k} = ${tomlString(v)}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

export function materializeCloudflareDeployDir(
  outDir: string,
  options: {
    workerName?: string;
    bucketName?: string;
    compatibilityDate?: string;
    customDomain?: string;
    workersDev?: boolean;
    hostEmail?: string;
    cfAccessTeamDomain?: string;
    cfAccessAud?: string;
    oidcIssuer?: string;
    oidcJwksUri?: string;
    oidcAud?: string;
  } = {},
  assets?: BundledAssets,
  fontNames?: string[],
): { dir: string; files: string[] } {
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });

  const workerName = options.workerName?.trim() || "prozen-relay";
  const bucketName = options.bucketName?.trim() || "prozen-relay-assets";

  const workerPath = join(dir, "worker.mjs");
  const assetsPath = join(dir, "worker-assets.mjs");
  const tomlPath = join(dir, "wrangler.toml");

  writeFileSync(workerPath, EMBEDDED_WORKER_SOURCE, "utf8");
  writeFileSync(assetsPath, synthesizeWorkerAssetsModule(assets, fontNames), "utf8");
  writeFileSync(
    tomlPath,
    renderWranglerToml({
      workerName,
      bucketName,
      compatibilityDate: options.compatibilityDate,
      customDomain: options.customDomain,
      workersDev: options.workersDev,
      hostEmail: options.hostEmail,
      cfAccessTeamDomain: options.cfAccessTeamDomain,
      cfAccessAud: options.cfAccessAud,
      oidcIssuer: options.oidcIssuer,
      oidcJwksUri: options.oidcJwksUri,
      oidcAud: options.oidcAud,
    }),
    "utf8",
  );

  return { dir, files: [workerPath, assetsPath, tomlPath] };
}

function defaultRunCommand(cmd: string[], options: { cwd: string; stdin?: string }): CommandRunResult {
  const proc = Bun.spawnSync(cmd, {
    cwd: options.cwd,
    stdin: options.stdin !== undefined ? new TextEncoder().encode(options.stdin) : "inherit",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

export function detectCloudflareCli(): string[] {
  if (Bun.which("wrangler")) return ["wrangler"];
  if (Bun.which("npx")) return ["npx", "wrangler"];
  if (Bun.which("bunx")) return ["bunx", "wrangler"];
  throw new Error(
    "Could not find `wrangler` (or `npx`) on PATH. Install Wrangler (`brew install cloudflare-wrangler` or `npm i -g wrangler`), or pass --out-dir to export the Cloudflare bundle.",
  );
}

export function extractDeployedUrlFromOutput(output: string): string | null {
  const matches = output.match(/https:\/\/[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?/gi);
  if (!matches) return null;
  // Prefer a workers.dev or custom domain URL over docs links
  for (const url of matches) {
    if (url.includes("developers.cloudflare.com") || url.includes("dash.cloudflare.com")) continue;
    return url.replace(/\/+$/, "");
  }
  return null;
}

/**
 * Deploy the embedded Prozen Relay Worker to Cloudflare via `wrangler` (Option 2:
 * zero cloned repo required; Cloudflare's official CLI handles auth, migrations, and deploy).
 */
export function deployCloudflareRelay(options: CloudflareDeployOptions = {}): CloudflareDeployResult {
  const existingProfile = readRelayConfig(options.configDir);
  const existingResolved = resolveEffectiveRelayConnection(
    undefined,
    options.configDir,
    process.env,
    options.secretRunCmd,
  );
  const prevDeploy = existingProfile?.deployConfig;

  const workerName = options.workerName?.trim() || prevDeploy?.workerName || "prozen-relay";
  const bucketName = options.bucketName?.trim() || prevDeploy?.bucketName || "prozen-relay-assets";
  const customDomain = options.customDomain?.trim() || prevDeploy?.customDomain;
  const workersDev = options.workersDev !== undefined ? options.workersDev : prevDeploy?.workersDev;
  const cfAccessTeamDomain =
    options.cfAccessTeamDomain?.trim() || prevDeploy?.cfAccessTeamDomain;
  const cfAccessAud = options.cfAccessAud?.trim() || prevDeploy?.cfAccessAud;
  const oidcIssuer = options.oidcIssuer?.trim() || prevDeploy?.oidcIssuer;
  const oidcJwksUri = options.oidcJwksUri?.trim() || prevDeploy?.oidcJwksUri;
  const oidcAud = options.oidcAud?.trim() || prevDeploy?.oidcAud;

  const cliCmd = options.cliCmd ?? detectCloudflareCli();
  const run = options.runCmd ?? defaultRunCommand;

  let hostToken = options.hostToken || existingResolved.hostToken || "";
  let generatedNewToken = false;
  if (!hostToken) {
    hostToken = generateRelayToken();
    generatedNewToken = true;
  }

  const hostEmail = options.hostEmail ?? existingProfile?.hostEmail;
  const effectiveSecrets = options.secrets ?? existingProfile?.secrets;
  const secretsMode: RelaySecretsMode = effectiveSecrets?.mode ?? "json";
  const keepOutDir = Boolean(options.outDir);
  const workDir = options.outDir
    ? resolve(options.outDir)
    : mkdtempSync(join(tmpdir(), "prozen-cf-deploy-"));

  try {
    options.onLog?.(`Materializing Cloudflare Worker bundle in ${workDir}...`);
    materializeCloudflareDeployDir(workDir, {
      workerName,
      bucketName,
      compatibilityDate: options.compatibilityDate,
      customDomain,
      workersDev,
      hostEmail,
      cfAccessTeamDomain,
      cfAccessAud,
      oidcIssuer,
      oidcJwksUri,
      oidcAud,
    });

    // 1. Ensure private R2 bucket exists (idempotent)
    if (!options.skipBucket) {
      options.onLog?.(`Ensuring private R2 bucket "${bucketName}" exists...`);
      const r2Res = run([...cliCmd, "r2", "bucket", "create", bucketName], { cwd: workDir });
      const combined = `${r2Res.stdout}\n${r2Res.stderr}`;
      const alreadyExists = /already exists|10004/i.test(combined);
      if (r2Res.exitCode !== 0 && !alreadyExists) {
        throw new Error(
          `Failed to create R2 bucket "${bucketName}" (exit ${r2Res.exitCode}):\n${combined.trim()}`,
        );
      }
    }

    // 2. Deploy Worker + SQLite Durable Object
    options.onLog?.(`Deploying Worker "${workerName}" via ${cliCmd.join(" ")}...`);
    const deployRes = run([...cliCmd, "deploy"], { cwd: workDir });
    const deployCombined = `${deployRes.stdout}\n${deployRes.stderr}`;
    if (deployRes.exitCode !== 0) {
      throw new Error(
        `Cloudflare deploy failed (exit ${deployRes.exitCode}):\n${deployCombined.trim()}`,
      );
    }

    // 3. Upload encrypted PROZEN_HOST_SECRET
    if (!options.skipSecret) {
      options.onLog?.("Uploading PROZEN_HOST_SECRET...");
      const secRes = run([...cliCmd, "secret", "put", "PROZEN_HOST_SECRET"], {
        cwd: workDir,
        stdin: hostToken,
      });
      if (secRes.exitCode !== 0) {
        throw new Error(
          `Failed to upload PROZEN_HOST_SECRET (exit ${secRes.exitCode}):\n${secRes.stderr || secRes.stdout}`,
        );
      }
    }

    const detectedUrl = extractDeployedUrlFromOutput(deployCombined);
    const relayUrl = customDomain
      ? `https://${customDomain.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}`
      : detectedUrl || existingProfile?.relayUrl || "";

    const extraHeaders: Record<string, string> = {};
    if (options.cfAccessClientId && options.cfAccessClientSecret) {
      extraHeaders["CF-Access-Client-Id"] = options.cfAccessClientId;
      extraHeaders["CF-Access-Client-Secret"] = options.cfAccessClientSecret;
    }

    if (relayUrl || hostToken) {
      saveRelayConfig(
        {
          relayUrl: relayUrl || undefined,
          hostToken,
          hostEmail,
          provider: "cloudflare",
          secrets: effectiveSecrets,
          headers: Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
          deployConfig: {
            workerName,
            bucketName,
            customDomain,
            workersDev,
            cfAccessTeamDomain,
            cfAccessAud,
            oidcIssuer,
            oidcJwksUri,
            oidcAud,
          },
          runCmd: options.secretRunCmd,
        },
        options.configDir,
      );
    }

    return {
      workerName,
      bucketName,
      relayUrl,
      hostToken,
      generatedNewToken,
      secretsMode,
      outDir: keepOutDir ? workDir : undefined,
    };
  } finally {
    if (!keepOutDir) {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup failure
      }
    }
  }
}

/**
 * Tear down a Cloudflare Prozen Relay deployed via `prozen relay deploy cloudflare`:
 *   1. Empties the private R2 bucket through the Worker's host-admin `DELETE /admin/assets`
 *      endpoint (unless `--keep-bucket`), so no R2 S3 API keys are needed.
 *   2. Deletes the Worker (immediately stopping all routes & Durable Object SQLite state).
 *   3. Deletes the R2 bucket via `wrangler r2 bucket delete` (unless `--keep-bucket`).
 *   4. Clears `~/.config/prozen/relay.json` and removes matching entries from `published.json`
 *      (unless `--keep-config`).
 *
 * Requires `yes: true` (`--yes` / `-y`); otherwise returns a safe dry-run plan.
 */
export async function destroyCloudflareRelay(
  options: CloudflareDestroyOptions = {},
): Promise<CloudflareDestroyResult> {
  const existingProfile = readRelayConfig(options.configDir);
  const resolved = resolveEffectiveRelayConnection(options.relay, options.configDir);
  const prevDeploy = existingProfile?.deployConfig;

  const workerName = options.workerName?.trim() || prevDeploy?.workerName || "prozen-relay";
  const bucketName = options.bucketName?.trim() || prevDeploy?.bucketName || "prozen-relay-assets";
  const relayUrl = resolved.relayUrl;

  if (!options.yes) {
    return {
      dryRun: true,
      workerName,
      bucketName,
      relayUrl,
      purgedObjects: 0,
      workerDeleted: false,
      bucketDeleted: false,
      configCleared: false,
      removedPublishedSessions: 0,
    };
  }

  const cliCmd = options.cliCmd ?? detectCloudflareCli();
  const run = options.runCmd ?? defaultRunCommand;
  const doFetch = options.fetchFn ?? fetch;

  let purgedObjects = 0;

  // 1. Empty private R2 bucket via the Worker's host-only DELETE /admin/assets endpoint
  if (!options.keepBucket && relayUrl && resolved.hostToken) {
    options.onLog?.(`Purging R2 objects via ${relayUrl}/admin/assets...`);
    try {
      for (let page = 0; page < 20; page++) {
        const res = await doFetch(`${relayUrl}/admin/assets`, {
          method: "DELETE",
          headers: {
            ...resolved.headers,
            Authorization: `Bearer ${resolved.hostToken}`,
          },
          redirect: "manual",
        });
        if (!res.ok) {
          options.onLog?.(
            `Skipped remote R2 purge (HTTP ${res.status}; Worker may be older or unreachable).`,
          );
          break;
        }
        const json = (await res.json().catch(() => null)) as
          | { ok?: boolean; deleted?: number; truncated?: boolean }
          | null;
        if (!json || typeof json.deleted !== "number") break;
        purgedObjects += json.deleted;
        if (!json.truncated) break;
      }
      if (purgedObjects > 0) {
        options.onLog?.(`Purged ${purgedObjects} object(s) from R2 bucket "${bucketName}".`);
      }
    } catch (err) {
      options.onLog?.(
        `Skipped remote R2 purge (${err instanceof Error ? err.message : String(err)}).`,
      );
    }
  }

  // Run wrangler in an isolated empty temp directory so stray local configs cannot interfere
  const workDir = mkdtempSync(join(tmpdir(), "prozen-cf-destroy-"));
  let workerDeleted = false;
  let workerAlreadyMissing = false;
  let bucketDeleted = false;
  let bucketAlreadyMissing = false;
  let bucketWarning: string | undefined;

  try {
    // 2. Delete the Cloudflare Worker (stops serving & destroys Durable Object SQLite state)
    options.onLog?.(`Deleting Cloudflare Worker "${workerName}" via ${cliCmd.join(" ")}...`);
    const delWorkerRes = run([...cliCmd, "delete", "--name", workerName, "--force"], {
      cwd: workDir,
    });
    const delWorkerCombined = `${delWorkerRes.stdout}\n${delWorkerRes.stderr}`;
    const workerNotFound = /not found|could not find|does not exist|10007/i.test(delWorkerCombined);
    if (delWorkerRes.exitCode !== 0 && !workerNotFound) {
      throw new Error(
        `Failed to delete Worker "${workerName}" (exit ${delWorkerRes.exitCode}):\n${delWorkerCombined.trim()}`,
      );
    }
    workerDeleted = true;
    workerAlreadyMissing = workerNotFound;

    // 3. Delete the private R2 bucket (unless --keep-bucket)
    if (!options.keepBucket) {
      options.onLog?.(`Deleting R2 bucket "${bucketName}"...`);
      const delBucketRes = run([...cliCmd, "r2", "bucket", "delete", bucketName], {
        cwd: workDir,
      });
      const delBucketCombined = `${delBucketRes.stdout}\n${delBucketRes.stderr}`;
      const bucketNotFound = /not found|does not exist|10006/i.test(delBucketCombined);
      const bucketNotEmpty = /not empty|10008/i.test(delBucketCombined);
      if (delBucketRes.exitCode === 0 || bucketNotFound) {
        bucketDeleted = true;
        bucketAlreadyMissing = bucketNotFound;
      } else if (bucketNotEmpty) {
        bucketWarning =
          `R2 bucket "${bucketName}" is not empty and could not be deleted automatically. ` +
          `Empty it in Cloudflare Dashboard -> R2 Object Storage -> ${bucketName} -> Settings -> Empty bucket, ` +
          `then run: ${cliCmd.join(" ")} r2 bucket delete ${bucketName}`;
      } else {
        bucketWarning = `Failed to delete R2 bucket "${bucketName}" (exit ${delBucketRes.exitCode}): ${delBucketCombined.trim()}`;
      }
    }
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Ignore temp cleanup failure
    }
  }

  // 4. Clear local relay profile and published session registry entries for this relay
  let configCleared = false;
  let removedPublishedSessions = 0;
  if (!options.keepConfig) {
    const urlsToClear = new Set<string>();
    if (relayUrl) urlsToClear.add(relayUrl);
    if (existingProfile?.relayUrl) urlsToClear.add(existingProfile.relayUrl);
    for (const u of urlsToClear) {
      removedPublishedSessions += removePublishedSessionsByRelayUrl(u, options.configDir);
    }
    configCleared = clearRelayConfig(options.configDir);
  }

  return {
    dryRun: false,
    workerName,
    bucketName,
    relayUrl,
    purgedObjects,
    workerDeleted,
    workerAlreadyMissing,
    bucketDeleted,
    bucketAlreadyMissing,
    bucketWarning,
    configCleared,
    removedPublishedSessions,
  };
}

/**
 * Export a provider-agnostic self-hosted Docker + Caddy + optional S3 deployment bundle
 * running `prozen relay serve`.
 */
export function exportDockerRelay(options: DockerExportOptions): { dir: string; files: string[] } {
  const dir = resolve(options.outDir);
  mkdirSync(dir, { recursive: true });

  const port = options.port ?? 8787;
  const domain = options.domain?.trim() || "prozen.example.com";

  const dockerfile = `# Self-hosted Prozen Collaborative Relay (provider-agnostic)
# Place your Linux \`prozen\` binary next to this Dockerfile (or download from GitHub Releases).
FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --shell /usr/sbin/nologin prozen

COPY prozen /usr/local/bin/prozen
RUN chmod +x /usr/local/bin/prozen && mkdir -p /data && chown prozen:prozen /data

USER prozen
VOLUME ["/data"]
EXPOSE ${port}

ENV PORT=${port}
ENV HOST=0.0.0.0
ENV PROZEN_DATA_DIR=/data

ENTRYPOINT ["/usr/local/bin/prozen", "relay", "serve"]
`;

  const compose = `services:
  prozen-relay:
    build: .
    restart: unless-stopped
    env_file:
      - .env
    volumes:
      - prozen-data:/data
    expose:
      - "${port}"

  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    depends_on:
      - prozen-relay
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config

volumes:
  prozen-data:
  caddy-data:
  caddy-config:
`;

  const caddyfile = `${domain} {
  reverse_proxy prozen-relay:${port} {
    # Flush SSE streams immediately for HTTP/2 fallback
    flush_interval -1
  }
}
`;

  const envExample = `# Required host admin secret (min 16 chars; generate with: openssl rand -hex 32)
PROZEN_HOST_SECRET=replace-with-strong-random-secret
PROZEN_HOST_EMAIL=you@yourdomain.com

# --- Optional: S3-compatible object storage (AWS S3, Backblaze B2, Tigris, R2, MinIO, DO Spaces) ---
# Leave unset to store content-addressed Pass-1 assets on local disk (/data/assets).
# PROZEN_S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com
# PROZEN_S3_BUCKET=prozen-relay-assets
# PROZEN_S3_REGION=us-west-004
# PROZEN_S3_ACCESS_KEY_ID=
# PROZEN_S3_SECRET_ACCESS_KEY=
# PROZEN_S3_PREFIX=prozen

# --- Optional: Identity Provider Auth (choose one, or leave unset for capability-token URLs) ---
# Option A: Generic OIDC RS256 JWKS (Auth0, Keycloak, Authentik, Okta, etc.)
# PROZEN_OIDC_ISSUER=https://auth.yourdomain.com
# PROZEN_OIDC_JWKS_URI=https://auth.yourdomain.com/.well-known/jwks.json
# PROZEN_OIDC_AUD=prozen-relay

# Option B: Trusted reverse proxy header (Authelia / OAuth2-Proxy / Tailscale)
# PROZEN_TRUSTED_EMAIL_HEADER=Remote-Email
# PROZEN_TRUSTED_NAME_HEADER=Remote-Name

# Option C: Cloudflare Zero Trust Access (when proxying through Cloudflare)
# CF_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com
# CF_ACCESS_AUD=
`;

  const readme = `# Self-Hosted Prozen Relay (Docker + Caddy)

Run your own air-gapped Prozen collaboration relay on any Linux VPS, lab server, Fly.io, or Railway — using either local disk storage or any S3-compatible bucket (AWS S3, Backblaze B2, Tigris, Cloudflare R2, MinIO, DigitalOcean Spaces).

## Quick Start

1. Copy your Linux \`prozen\` binary into this directory (\`./prozen\`).
2. Copy \`.env.example\` to \`.env\` and set a strong \`PROZEN_HOST_SECRET\`:
   \`\`\`bash
   cp .env.example .env
   \`\`\`
3. Update \`Caddyfile\` with your domain (currently \`${domain}\`).
4. Start the relay:
   \`\`\`bash
   docker compose up -d --build
   \`\`\`
5. Point your local \`prozen\` CLI at your new relay:
   \`\`\`bash
   prozen relay config --url https://${domain} --token "<your PROZEN_HOST_SECRET>" --provider self-hosted
   prozen relay status
   prozen publish paper.qmd --with-tokens
   \`\`\`
`;

  const written = [
    [join(dir, "Dockerfile"), dockerfile],
    [join(dir, "docker-compose.yml"), compose],
    [join(dir, "Caddyfile"), caddyfile],
    [join(dir, ".env.example"), envExample],
    [join(dir, "README.md"), readme],
  ] as const;

  for (const [p, content] of written) {
    writeFileSync(p, content, "utf8");
  }

  return { dir, files: written.map(([p]) => p) };
}
