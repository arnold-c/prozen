#!/usr/bin/env bun
import { existsSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import type {
  BranchAccessScope,
  CollaboratorPermissionOverride,
  CommentPermissionLevel,
} from "@prozen/shared";
import { getBundledAssets, LUA_FILTER_SOURCE } from "./assets.ts";
import { findModifiedQmdFilesSince } from "./cache.ts";
import { canonicalPath, registerSession, unregisterSession } from "./lockfile.ts";
import { extractManifest, extractProjectManifests } from "./manifest.ts";
import {
  type CacheLocation,
  type QuartoProjectInfo,
  cleanupPathsList,
  computePageRoute,
  inspectQuartoProject,
  isMultiPageProjectType,
  pruneStaleShadowFiles,
  runFullQuartoProjectRender,
  runFullQuartoRender,
  runQuartoPass1,
  runQuartoProjectPageResync,
  runQuartoProjectPass1,
  toPosixRel,
} from "./quarto.ts";
import { ProzenServer, type ProjectPageRuntime } from "./server.ts";
import { BunRelayServer } from "../../relay/src/bun-server.ts";
import { S3AssetStore } from "../../relay/src/s3-asset-store.ts";
import type { RelayAuthConfig } from "../../relay/src/auth.ts";
import {
  type ParsedCollaboratorGrant,
  checkRelayStatus,
  fetchRelayLog,
  findPublishedSession,
  formatAccessPolicySummary,
  formatRevisionTreeAscii,
  formatSessionListTable,
  getRelayAccess,
  listRelaySessions,
  parseBranchScopeSpec,
  parseCollaboratorGrantSpec,
  parseCommentLevelSpec,
  parseExpiresSpec,
  publishToRelay,
  pullAllBranchesFromRelay,
  pullFromRelay,
  resetRelayData,
  restoreRelaySession,
  revokeRelaySession,
  updateRelayAccess,
  updateRelaySession,
} from "./relay-client.ts";
import {
  clearRelayConfig,
  generateRelayToken,
  getRelayConfigPath,
  maskSecret,
  migrateRelaySecrets,
  parseHeaderSpec,
  readRelayConfig,
  resolveEffectiveRelayConnection,
  saveRelayConfig,
  type RelaySecretsConfig,
  type RelaySecretsMode,
} from "./relay-config.ts";
import {
  deployCloudflareRelay,
  destroyCloudflareRelay,
  exportDockerRelay,
  materializeCloudflareDeployDir,
} from "./relay-deploy.ts";
import { renderHelp, resolveHelpKey } from "./help.ts";
import {
  SUPPORTED_SHELLS,
  generateCompletionScript,
  isSupportedShell,
  runCompleteCommand,
} from "./completion.ts";
import rootPackage from "../../package.json" with { type: "json" };

const SEMVER_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function resolveCliVersion(buildVersion: string | undefined, fallback: string): string {
  const trimmed = buildVersion?.trim();
  if (!trimmed) return fallback;
  const normalized = trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
  return SEMVER_VERSION_RE.test(normalized) ? normalized : fallback;
}

const VERSION = resolveCliVersion(process.env.PROZEN_BUILD_VERSION, rootPackage.version);
const DEFAULT_PORT = 4343;

export type ProjectModeOption = "auto" | "project" | "single";

export interface CliArgs {
  docPath: string;
  projectMode: ProjectModeOption;
  port: number;
  portExplicit: boolean;
  host: string;
  openBrowser: boolean;
  cacheLoc: CacheLocation;
  useCache: boolean;
  forceRender: boolean;
  fullRender: boolean;
  renderCmd?: string;
  reuseHtmlPath?: string;
  reuseSiteDir?: string;
  browserEdit: boolean;
  quartoBin: string;
  extraQuartoArgs: string[];
}

export type ResolvedCliTarget =
  | { kind: "single"; docPath: string }
  | { kind: "project"; project: QuartoProjectInfo; initialRoute?: string };

export function resolveCliTargetMode(
  args: Pick<CliArgs, "docPath" | "projectMode" | "quartoBin">,
  options?: { skipQuartoCli?: boolean },
): ResolvedCliTarget {
  const targetAbs = resolve(args.docPath);
  const exists = existsSync(targetAbs);
  const isDir = exists && statSync(targetAbs).isDirectory();
  const base = basename(targetAbs).toLowerCase();
  const isQuartoConfig = base === "_quarto.yml" || base === "_quarto.yaml";

  if (isDir || isQuartoConfig) {
    if (args.projectMode === "single") {
      throw new Error(`--single cannot be used with a directory or _quarto.yml target: ${args.docPath}`);
    }
    const project = inspectQuartoProject(targetAbs, {
      quartoBin: args.quartoBin,
      skipQuartoCli: options?.skipQuartoCli,
    });
    if (!project) {
      throw new Error(`No _quarto.yml or _quarto.yaml found in or above: ${targetAbs}`);
    }
    return { kind: "project", project };
  }

  if (args.projectMode === "single") {
    return { kind: "single", docPath: targetAbs };
  }

  const project = inspectQuartoProject(targetAbs, {
    quartoBin: args.quartoBin,
    skipQuartoCli: options?.skipQuartoCli,
  });

  if (args.projectMode === "project") {
    if (!project) {
      throw new Error(`--project requested, but no _quarto.yml or _quarto.yaml found above: ${targetAbs}`);
    }
    const initialRoute =
      extname(targetAbs).toLowerCase() === ".qmd"
        ? computePageRoute(project.projectDir, targetAbs)
        : undefined;
    return { kind: "project", project, initialRoute };
  }

  // Auto mode: switch to project mode automatically for website/book projects
  if (project && isMultiPageProjectType(project.projectType)) {
    const initialRoute =
      extname(targetAbs).toLowerCase() === ".qmd"
        ? computePageRoute(project.projectDir, targetAbs)
        : undefined;
    return { kind: "project", project, initialRoute };
  }

  return { kind: "single", docPath: targetAbs };
}

function printHelp(commandPath: string[] = []): void {
  console.log(renderHelp(commandPath, { version: VERSION, defaultPort: DEFAULT_PORT }));
}

export function parseCliArgs(argv: string[]): CliArgs {
  let docPath: string | null = null;
  let projectMode: ProjectModeOption = "auto";
  let port = DEFAULT_PORT;
  let portExplicit = false;
  let host = "127.0.0.1";
  let openBrowser = false;
  let cacheLoc: CacheLocation = "tmp";
  let useCache = true;
  let forceRender = false;
  let fullRender = false;
  let renderCmd: string | undefined;
  let reuseHtmlFlag = false;
  let reuseHtmlExplicit: string | undefined;
  let reuseSiteDir: string | undefined;
  let browserEdit = true;
  let quartoBin = "quarto";
  const extraQuartoArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      extraQuartoArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    }
    if (arg === "-v" || arg === "--version") {
      console.log(`prozen ${VERSION}`);
      process.exit(0);
    }
    if (arg === "-p" || arg === "--port") {
      const next = argv[++i];
      if (!next || !/^\d+$/.test(next)) {
        throw new Error(`Invalid --port value: ${next ?? "(missing)"}`);
      }
      port = Number(next);
      portExplicit = true;
      continue;
    }
    if (arg === "--host") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --host");
      host = next;
      continue;
    }
    if (arg === "-o" || arg === "--open") {
      openBrowser = true;
      continue;
    }
    if (arg === "--no-browser") {
      openBrowser = false;
      continue;
    }
    if (arg === "--cache-loc") {
      const next = argv[++i];
      if (next !== "tmp" && next !== "adjacent") {
        throw new Error(`Invalid --cache-loc value: ${next ?? "(missing)"} (expected "tmp" or "adjacent")`);
      }
      cacheLoc = next;
      continue;
    }
    if (arg === "--render") {
      forceRender = true;
      continue;
    }
    if (arg === "--full-render") {
      fullRender = true;
      continue;
    }
    if (arg === "--render-cmd") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --render-cmd");
      renderCmd = next;
      continue;
    }
    if (arg === "--no-cache") {
      useCache = false;
      continue;
    }
    if (arg === "--project") {
      if (projectMode === "single") {
        throw new Error("Cannot combine --project and --single");
      }
      projectMode = "project";
      continue;
    }
    if (arg === "--single") {
      if (projectMode === "project") {
        throw new Error("Cannot combine --project and --single");
      }
      projectMode = "single";
      continue;
    }
    if (arg === "--reuse-site") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --reuse-site");
      reuseSiteDir = resolve(next);
      continue;
    }
    if (arg === "--reuse-html") {
      reuseHtmlFlag = true;
      const peek = argv[i + 1];
      if (peek && !peek.startsWith("-") && peek.endsWith(".html")) {
        reuseHtmlExplicit = argv[++i];
      }
      continue;
    }
    if (arg === "--no-edit" || arg === "--read-only") {
      browserEdit = false;
      continue;
    }
    if (arg === "--quarto-bin") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --quarto-bin");
      quartoBin = next;
      continue;
    }
    if (arg === "--quarto-args") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --quarto-args");
      extraQuartoArgs.push(...next.split(/\s+/).filter(Boolean));
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (!docPath) {
      docPath = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  if (!docPath) {
    printHelp();
    process.exit(1);
  }

  const resolvedDoc = resolve(docPath);
  let reuseHtmlPath: string | undefined;
  if (reuseHtmlFlag) {
    if (reuseHtmlExplicit) {
      reuseHtmlPath = resolve(reuseHtmlExplicit);
    } else {
      const base = basename(resolvedDoc, extname(resolvedDoc));
      reuseHtmlPath = join(dirname(resolvedDoc), `${base}.html`);
    }
  }

  return {
    docPath: resolvedDoc,
    projectMode,
    port,
    portExplicit,
    host,
    openBrowser,
    cacheLoc,
    useCache,
    forceRender,
    fullRender,
    renderCmd,
    reuseHtmlPath,
    reuseSiteDir,
    browserEdit,
    quartoBin,
    extraQuartoArgs,
  };
}

function openUrlInBrowser(url: string): void {
  const platform = process.platform;
  const cmd =
    platform === "darwin"
      ? ["open", url]
      : platform === "win32"
        ? ["cmd", "/c", "start", "", url]
        : ["xdg-open", url];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // Non-fatal if browser launcher is unavailable
  }
}

function parseEmailList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

async function runRelaySubcommand(subcmd: string, argv: string[]): Promise<void> {
  if (argv.includes("-h") || argv.includes("--help")) {
    printHelp([subcmd]);
    return;
  }

  let target: string | null = null;
  let relayUrl: string | undefined;
  let hostToken: string | undefined;
  const customHeaders: Record<string, string> = {};
  let cfAccessClientId: string | undefined;
  let cfAccessClientSecret: string | undefined;
  let sessionId: string | undefined;
  let createNew = false;
  let overwriteProse = false;
  let allBranchesExplicit = false;
  let allBranchesFlagSeen = false;
  let localOnly = false;
  let title: string | undefined;
  let message: string | undefined;
  let branchId: string | undefined;
  let revId: string | undefined;
  let updateAllBranches = true;
  let pullAllBranches = false;
  let branchPrefix: string | undefined;
  let hostEmail: string | undefined;
  const editors: string[] = [];
  const commenters: string[] = [];
  const viewers: string[] = [];
  let editorsSpecified = false;
  let commentersSpecified = false;
  let viewersSpecified = false;
  const addEditors: string[] = [];
  const addCommenters: string[] = [];
  const addViewers: string[] = [];
  const removeEmails: string[] = [];
  let commenterBranches: BranchAccessScope | undefined;
  let commenterHistory: boolean | undefined;
  let commenterCommentLevel: CommentPermissionLevel | undefined;
  let viewerBranches: BranchAccessScope | undefined;
  let viewerHistory: boolean | undefined;
  const grants: ParsedCollaboratorGrant[] = [];
  const resetGrants: string[] = [];
  let editToken: string | undefined;
  let commentToken: string | undefined;
  let viewToken: string | undefined;
  let generateTokens = false;
  let requireToken: boolean | undefined;
  let expiresAt: string | null | undefined;
  let accessSpecified = false;
  let reuseHtmlFlag = false;
  let reuseHtmlExplicit: string | undefined;
  let reuseSiteDir: string | undefined;
  let projectMode: ProjectModeOption = "auto";
  let forceRender = false;
  let fullRender = false;
  let renderCmd: string | undefined;
  let useCache = true;
  let cacheLoc: CacheLocation = "tmp";
  let quartoBin = "quarto";
  const extraQuartoArgs: string[] = [];
  let dryRun = false;
  let allowUnsafe = false;
  let createJjChange = false;
  let useGit = false;
  let squashPull = false;
  let allRevisionsPull = false;
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      extraQuartoArgs.push(...argv.slice(i + 1));
      break;
    }
    const nextVal = (flag: string) => {
      const v = argv[++i];
      if (!v) throw new Error(`Missing value for ${flag}`);
      return v;
    };

    if (arg === "--relay" || arg === "--url") relayUrl = nextVal(arg);
    else if (arg === "--token") hostToken = nextVal(arg);
    else if (arg === "-H" || arg === "--header") {
      const [hName, hVal] = parseHeaderSpec(nextVal(arg));
      customHeaders[hName] = hVal;
    } else if (arg === "--cf-client-id") cfAccessClientId = nextVal(arg);
    else if (arg === "--cf-client-secret") cfAccessClientSecret = nextVal(arg);
    else if (arg === "--session") sessionId = nextVal(arg);
    else if (arg === "--new") createNew = true;
    else if (arg === "--update") {
      throw new Error(
        `The --update flag has been replaced by 'prozen update <document.qmd|sessionId>'.\n` +
          `Example: prozen update paper.qmd --render -m "Updated figures"`,
      );
    }
    else if (arg === "--overwrite") overwriteProse = true;
    else if (arg === "--local") localOnly = true;
    else if (arg === "--title") title = nextVal(arg);
    else if (arg === "-m" || arg === "--message") message = nextVal(arg);
    else if (arg === "--branch" || arg === "-b") branchId = nextVal(arg);
    else if (arg === "--rev" || arg === "-r") revId = nextVal(arg);
    else if (arg === "--all-branches") {
      updateAllBranches = true;
      allBranchesExplicit = true;
      allBranchesFlagSeen = true;
      pullAllBranches = true;
    } else if (arg === "--no-all-branches") {
      updateAllBranches = false;
      allBranchesExplicit = false;
      allBranchesFlagSeen = true;
      pullAllBranches = false;
    } else if (arg === "--branch-prefix") branchPrefix = nextVal(arg);
    else if (arg === "--host-email") {
      hostEmail = nextVal(arg);
      accessSpecified = true;
    } else if (arg === "--editors" || arg === "--editor") {
      editors.push(...parseEmailList(nextVal(arg)));
      editorsSpecified = true;
      accessSpecified = true;
    } else if (arg === "--commenters" || arg === "--commenter") {
      commenters.push(...parseEmailList(nextVal(arg)));
      commentersSpecified = true;
      accessSpecified = true;
    } else if (arg === "--viewers" || arg === "--viewer") {
      viewers.push(...parseEmailList(nextVal(arg)));
      viewersSpecified = true;
      accessSpecified = true;
    } else if (arg === "--add-editor" || arg === "--add-editors") {
      addEditors.push(...parseEmailList(nextVal(arg)));
      accessSpecified = true;
    } else if (arg === "--add-commenter" || arg === "--add-commenters") {
      addCommenters.push(...parseEmailList(nextVal(arg)));
      accessSpecified = true;
    } else if (arg === "--add-viewer" || arg === "--add-viewers") {
      addViewers.push(...parseEmailList(nextVal(arg)));
      accessSpecified = true;
    } else if (arg === "--remove" || arg === "--remove-collaborator") {
      removeEmails.push(...parseEmailList(nextVal(arg)));
      accessSpecified = true;
    } else if (arg === "--commenter-all-branches") {
      commenterBranches = "all";
      accessSpecified = true;
    } else if (arg === "--no-commenter-all-branches") {
      commenterBranches = "main";
      accessSpecified = true;
    } else if (arg === "--commenter-branches") {
      commenterBranches = parseBranchScopeSpec(nextVal(arg));
      accessSpecified = true;
    } else if (arg === "--commenter-history") {
      commenterHistory = true;
      accessSpecified = true;
    } else if (arg === "--no-commenter-history") {
      commenterHistory = false;
      accessSpecified = true;
    } else if (arg === "--commenter-level") {
      commenterCommentLevel = parseCommentLevelSpec(nextVal(arg));
      accessSpecified = true;
    } else if (arg === "--viewer-history") {
      viewerHistory = true;
      accessSpecified = true;
    } else if (arg === "--no-viewer-history") {
      viewerHistory = false;
      accessSpecified = true;
    } else if (arg === "--viewer-all-branches") {
      viewerBranches = "all";
      accessSpecified = true;
    } else if (arg === "--no-viewer-all-branches") {
      viewerBranches = "main";
      accessSpecified = true;
    } else if (arg === "--viewer-branches") {
      viewerBranches = parseBranchScopeSpec(nextVal(arg));
      accessSpecified = true;
    } else if (arg === "--grant") {
      grants.push(parseCollaboratorGrantSpec(nextVal(arg)));
      accessSpecified = true;
    } else if (arg === "--reset-grant") {
      resetGrants.push(...parseEmailList(nextVal(arg)));
      accessSpecified = true;
    } else if (arg === "--with-tokens") {
      generateTokens = true;
      accessSpecified = true;
    } else if (arg === "--edit-token") {
      editToken = nextVal(arg);
      accessSpecified = true;
    } else if (arg === "--comment-token") {
      commentToken = nextVal(arg);
      accessSpecified = true;
    } else if (arg === "--view-token") {
      viewToken = nextVal(arg);
      accessSpecified = true;
    } else if (arg === "--require-token") {
      requireToken = true;
      accessSpecified = true;
    } else if (arg === "--no-require-token") {
      requireToken = false;
      accessSpecified = true;
    } else if (arg === "--expires") {
      const rawExp = nextVal(arg).trim();
      expiresAt =
        rawExp.toLowerCase() === "never" || rawExp.toLowerCase() === "none"
          ? null
          : parseExpiresSpec(rawExp);
      accessSpecified = true;
    } else if (arg === "--reuse-site") {
      reuseSiteDir = resolve(nextVal(arg));
    } else if (arg === "--project") {
      if (projectMode === "single") throw new Error("Cannot combine --project and --single");
      projectMode = "project";
    } else if (arg === "--single") {
      if (projectMode === "project") throw new Error("Cannot combine --project and --single");
      projectMode = "single";
    } else if (arg === "--reuse-html") {
      reuseHtmlFlag = true;
      const peek = argv[i + 1];
      if (peek && !peek.startsWith("-") && peek.endsWith(".html")) {
        reuseHtmlExplicit = argv[++i];
      }
    } else if (arg === "--render") forceRender = true;
    else if (arg === "--full-render") fullRender = true;
    else if (arg === "--render-cmd") renderCmd = nextVal(arg);
    else if (arg === "--no-cache") useCache = false;
    else if (arg === "--cache-loc") {
      const v = nextVal(arg);
      if (v !== "tmp" && v !== "adjacent") throw new Error(`Invalid --cache-loc: ${v}`);
      cacheLoc = v;
    } else if (arg === "--quarto-bin") quartoBin = nextVal(arg);
    else if (arg === "--quarto-args") extraQuartoArgs.push(...nextVal(arg).split(/\s+/).filter(Boolean));
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--allow-unsafe") allowUnsafe = true;
    else if (arg === "--jj") createJjChange = true;
    else if (arg === "--git") useGit = true;
    else if (arg === "--squash") squashPull = true;
    else if (arg === "--all-revisions") allRevisionsPull = true;
    else if (arg === "--replay") {
      squashPull = false;
      allRevisionsPull = false;
    } else if (arg === "--json") jsonOutput = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option for "${subcmd}": ${arg}`);
    else if (!target) target = arg;
    else throw new Error(`Unexpected positional argument: ${arg}`);
  }

  if (subcmd === "ls" || subcmd === "list") {
    const listed = await listRelaySessions({
      relay: {
        relayUrl,
        hostToken,
        headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
        cfAccessClientId,
        cfAccessClientSecret,
      },
      localOnly,
    });
    let sessions = listed.sessions;
    if (target) {
      const resolvedTarget = resolve(target);
      const canonTarget = canonicalPath(resolvedTarget);
      sessions = sessions.filter(
        (s) =>
          s.sessionId === target ||
          s.rootFile === canonTarget ||
          s.rootFile === resolvedTarget ||
          basename(s.rootFile) === target,
      );
    }
    if (jsonOutput) {
      console.log(JSON.stringify(sessions, null, 2));
    } else {
      console.log(formatSessionListTable(sessions));
      if (listed.remoteError) {
        console.error(`[prozen] Note: could not query remote relay index (${listed.remoteError}); showing local registry.`);
      }
    }
    return;
  }

  if (!target) {
    throw new Error(`Usage: prozen ${subcmd} <document.qmd|sessionId> [options]`);
  }

  if (subcmd === "publish") {
    if (overwriteProse || branchId || allBranchesFlagSeen) {
      throw new Error(
        `Flags --overwrite, --branch, and --all-branches/--no-all-branches apply to existing sessions. Use 'prozen update ${target} ...' instead.`,
      );
    }

    const resolvedDoc = resolve(target);
    let reuseHtmlPath: string | undefined;
    if (reuseHtmlFlag) {
      reuseHtmlPath = reuseHtmlExplicit
        ? resolve(reuseHtmlExplicit)
        : join(dirname(resolvedDoc), `${basename(resolvedDoc, extname(resolvedDoc))}.html`);
    }

    const effEditors = [...editors];
    const effCommenters = [...commenters];
    const effViewers = [...viewers];
    const collaboratorPermissions: Record<string, CollaboratorPermissionOverride> = {};

    for (const g of grants) {
      if (g.role === "editor") {
        if (!effEditors.includes(g.email)) effEditors.push(g.email);
      } else if (g.role === "commenter") {
        if (!effCommenters.includes(g.email)) effCommenters.push(g.email);
      } else if (g.role === "viewer") {
        if (!effViewers.includes(g.email)) effViewers.push(g.email);
      } else {
        const hostNorm = hostEmail?.trim().toLowerCase();
        const hasRole =
          g.email === hostNorm ||
          effEditors.includes(g.email) ||
          effCommenters.includes(g.email) ||
          effViewers.includes(g.email);
        if (!hasRole) {
          throw new Error(
            `Collaborator "${g.email}" in --grant is not listed in --editors, --commenters, or --viewers. ` +
              `Add them to a role flag or include a role in --grant (e.g. --grant ${g.email}:commenter,all-branches).`,
          );
        }
      }
      if (Object.keys(g.override).length > 0) {
        collaboratorPermissions[g.email] = {
          ...(collaboratorPermissions[g.email] ?? {}),
          ...g.override,
        };
      }
    }

    const hasCollabPerms = Object.keys(collaboratorPermissions).length > 0;
    const res = await publishToRelay({
      docPath: resolvedDoc,
      relay: {
        relayUrl,
        hostToken,
        headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
        cfAccessClientId,
        cfAccessClientSecret,
      },
      sessionId,
      createNew,
      title,
      message,
      access: {
        hostEmail,
        editors: effEditors,
        commenters: effCommenters,
        viewers: effViewers,
        editToken,
        commentToken,
        viewToken,
        requireToken,
        expiresAt: expiresAt ?? null,
        commenterBranches,
        commenterHistory,
        commenterCommentLevel,
        viewerBranches,
        viewerHistory,
        collaboratorPermissions: hasCollabPerms ? collaboratorPermissions : undefined,
      },
      generateTokens,
      reuseHtmlPath,
      reuseSiteDir,
      projectMode,
      forceRender,
      fullRender,
      renderCmd,
      useCache,
      cacheLoc,
      quartoBin,
      extraQuartoArgs,
      onLog: (line) => console.error(`[prozen] ${line}`),
    });

    console.log(
      `[prozen] Published session "${res.sessionId}" ` +
        `(rev ${res.revision.id}, ${res.watchedFiles.length} .qmd file(s), ` +
        `${res.totalAssets} allowlisted asset(s): ${res.uploadedAssets} uploaded, ${res.skippedAssets} cached)`,
    );
    console.log(`  Session URL: ${res.shareUrl}`);
    if (res.editUrl) console.log(`  Editor URL:    ${res.editUrl}`);
    if (res.commentUrl) console.log(`  Commenter URL: ${res.commentUrl}`);
    if (res.viewUrl) console.log(`  Viewer URL:    ${res.viewUrl}`);
    return;
  }

  if (subcmd === "update") {
    if (createNew) {
      throw new Error(
        `Flag --new is only used when creating a new session with 'prozen publish ${target} --new'.`,
      );
    }
    if (accessSpecified || generateTokens) {
      throw new Error(
        `Collaborator access flags cannot be passed to 'prozen update'. Run 'prozen access ${target} ...' to inspect or update permissions live without re-rendering.`,
      );
    }

    let reuseHtmlPath: string | undefined;
    if (reuseHtmlFlag) {
      if (reuseHtmlExplicit) {
        reuseHtmlPath = resolve(reuseHtmlExplicit);
      } else {
        const candidateTarget = resolve(target);
        const docForReuse = existsSync(candidateTarget)
          ? candidateTarget
          : findPublishedSession(sessionId ?? target)?.rootFile;
        if (docForReuse) {
          reuseHtmlPath = join(
            dirname(docForReuse),
            `${basename(docForReuse, extname(docForReuse))}.html`,
          );
        }
      }
    }

    const res = await updateRelaySession({
      target,
      sessionId,
      relay: {
        relayUrl,
        hostToken,
        headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
        cfAccessClientId,
        cfAccessClientSecret,
      },
      title,
      message,
      branchId,
      updateAllBranches,
      overwriteProse,
      overwriteAllBranches: overwriteProse && allBranchesExplicit,
      reuseHtmlPath,
      reuseSiteDir,
      projectMode,
      forceRender,
      fullRender,
      renderCmd,
      useCache,
      cacheLoc,
      quartoBin,
      extraQuartoArgs,
      onLog: (line) => console.error(`[prozen] ${line}`),
    });

    console.log(
      `[prozen] Updated session "${res.sessionId}" ` +
        `(rev ${res.revision.id}, ${res.watchedFiles.length} .qmd file(s), ` +
        `${res.totalAssets} allowlisted asset(s): ${res.uploadedAssets} uploaded, ${res.skippedAssets} cached)`,
    );
    const overwrittenSet = new Set(res.overwrittenBranches ?? []);
    if (overwrittenSet.size > 0) {
      console.log(
        `[prozen] Overwrote remote prose on branch(es): ${Array.from(overwrittenSet).join(", ")} (previous state preserved in revision history)`,
      );
    }
    const preservedBranches = (res.updatedBranches ?? []).filter((b) => !overwrittenSet.has(b));
    if (preservedBranches.length > 0) {
      console.log(
        `[prozen] Refreshed Pass-1 HTML on branch(es): ${preservedBranches.join(", ")} (collaborator prose preserved)`,
      );
    }
    if (res.removedFiles && res.removedFiles.length > 0) {
      for (const entry of res.removedFiles) {
        console.log(
          `[prozen] Pruned removed .qmd file(s) from "${entry.branchId}": ${entry.files.join(", ")}`,
        );
      }
    }
    if (res.conflicts && res.conflicts.length > 0) {
      console.warn(
        `[prozen] WARNING: 3-way merge conflict(s) prevented host .qmd changes from merging into remote branch prose:`,
      );
      for (const c of res.conflicts) {
        console.warn(
          `  • [${c.branchId}] ${c.file} (${c.conflictCount} conflict(s)) — remote prose kept; will morph over Pass-1 HTML`,
        );
      }
      console.warn(
        `  Run 'prozen pull ${target} --dry-run' to inspect remote edits, or 'prozen update ${target} --overwrite' to sync local .qmd files.`,
      );
    } else if (res.staleFilesByBranch) {
      const staleEntries = Object.entries(res.staleFilesByBranch).filter(([, files]) => files.length > 0);
      if (staleEntries.length > 0) {
        for (const [bId, files] of staleEntries) {
          console.log(
            `[prozen] Note: branch "${bId}" has remote prose differing from local files in: ${files.join(", ")} ` +
              `(will morph over Pass-1 HTML; run 'prozen pull ${target} --dry-run' to inspect or 'prozen update ${target} --overwrite' to sync local .qmd files)`,
          );
        }
      }
    }
    console.log(`  Session URL: ${res.shareUrl}`);
    if (res.editUrl) console.log(`  Editor URL:    ${res.editUrl}`);
    if (res.commentUrl) console.log(`  Commenter URL: ${res.commentUrl}`);
    if (res.viewUrl) console.log(`  Viewer URL:    ${res.viewUrl}`);
    return;
  }

  if (subcmd === "pull") {
    if (pullAllBranches) {
      if (branchId || revId) {
        throw new Error("Cannot combine --all-branches with --branch or --rev.");
      }
      if (createJjChange && useGit) {
        throw new Error("Cannot pass both --jj and --git.");
      }
      if (squashPull && allRevisionsPull) {
        throw new Error("Cannot combine --squash with --all-revisions.");
      }
      const res = await pullAllBranchesFromRelay({
        target,
        relay: {
          relayUrl,
          hostToken,
          headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
          cfAccessClientId,
          cfAccessClientSecret,
        },
        dryRun,
        allowUnsafe,
        vcs: createJjChange ? "jj" : useGit ? "git" : undefined,
        branchPrefix,
        squash: squashPull,
        allRevisions: allRevisionsPull,
        onLog: (line) => console.error(`[prozen] ${line}`),
      });

      const vcsKind = res.vcs === "jj" ? "jj bookmark(s)" : res.vcs === "git" ? "git branch(es)" : "branch(es)";
      console.log(
        `[prozen] ${dryRun ? "Dry-run multi-branch pull" : "Pulled"} ${res.sessionId}: ` +
          `${res.branches.length} ${vcsKind}`,
      );
      for (const br of res.branches) {
        const authors = br.authors.length > 0 ? ` by ${br.authors.join(", ")}` : "";
        const changedSummary =
          br.changedFiles.length === 0
            ? "no prose changes"
            : `${br.changedFiles.length} file(s) changed`;
        const conflictSummary =
          br.conflictedFiles.length > 0 ? `, CONFLICTS in ${br.conflictedFiles.join(", ")}` : "";
        console.log(
          `\n=== ${br.branchId} -> ${br.vcsBranch} (${br.revisionId}${authors}; ${changedSummary}${conflictSummary}) ===`,
        );
        for (const f of br.files) {
          if (!f.changed) continue;
          console.log(
            `--- ${f.file} (+${f.stats.added}/-${f.stats.removed}${f.hasConflicts ? `, ${f.conflictCount} CONFLICT(S)` : ""}) ---`,
          );
          console.log(f.diff);
        }
        const openComments = br.comments.filter((c) => !c.resolved);
        if (openComments.length > 0) {
          console.log(`Open comments (${openComments.length}):`);
          for (const c of openComments) {
            console.log(`  • [${c.file}] "${c.exactQuote}" — ${c.author.name}: ${c.body}`);
          }
        }
      }
      if (!dryRun && res.wroteVcs) {
        console.log(
          res.vcs === "jj"
            ? `\n[prozen] Created/updated ${res.branches.length} jj bookmark(s) (working copy restored to original change). Run 'jj log' or 'jj bookmark list' to inspect.`
            : `\n[prozen] Created/updated ${res.branches.length} git branch(es) (checked back out to original branch). Run 'git branch' to inspect.`,
        );
      }
      return;
    }

    if (createJjChange && useGit) {
      throw new Error("Cannot pass both --jj and --git.");
    }
    if (squashPull && allRevisionsPull) {
      throw new Error("Cannot combine --squash with --all-revisions.");
    }

    const res = await pullFromRelay({
      target,
      relay: {
        relayUrl,
        hostToken,
        headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
        cfAccessClientId,
        cfAccessClientSecret,
      },
      branchId,
      revId,
      dryRun,
      allowUnsafe,
      createJjChange,
      createGitCommit: useGit,
      squash: squashPull,
      allRevisions: allRevisionsPull,
      onLog: (line) => console.error(`[prozen] ${line}`),
    });

    console.log(
      `[prozen] ${dryRun ? "Dry-run pull" : "Pulled"} ${res.sessionId} (${res.branchId}@${res.revisionId})`,
    );
    if (res.authors.length > 0) {
      console.log(`[prozen] Contributors: ${res.authors.join(", ")}`);
    }
    if (res.jjChangeCreated) {
      const n = res.replayedCommits ?? 1;
      console.log(`[prozen] Replayed ${n} jj revision(s) with pulled edits.`);
    }
    if (res.gitCommitCreated) {
      const n = res.replayedCommits ?? 1;
      console.log(`[prozen] Replayed ${n} git commit(s) with pulled edits.`);
    }
    if (res.changedFiles.length === 0) {
      console.log("[prozen] No prose changes relative to local files.");
    } else {
      for (const f of res.files) {
        if (!f.changed) continue;
        console.log(
          `\n--- ${f.file} (+${f.stats.added}/-${f.stats.removed}${f.hasConflicts ? `, ${f.conflictCount} CONFLICT(S)` : ""}) ---`,
        );
        console.log(f.diff);
      }
      if (!dryRun) {
        console.log(`\n[prozen] Updated ${res.changedFiles.length} file(s) on disk.`);
      }
      if (res.conflictedFiles.length > 0) {
        console.warn(
          `[prozen] WARNING: Merge conflict markers inserted in: ${res.conflictedFiles.join(", ")}`,
        );
      }
    }
    if (res.comments.length > 0) {
      const open = res.comments.filter((c) => !c.resolved);
      console.log(
        `[prozen] Comments on branch: ${open.length} open, ${res.comments.length - open.length} resolved`,
      );
      for (const c of open) {
        console.log(`  • [${c.file}] "${c.exactQuote}" — ${c.author.name}: ${c.body}`);
      }
    }
    return;
  }

  if (subcmd === "log") {
    const history = await fetchRelayLog({
      target,
      relay: {
        relayUrl,
        hostToken,
        headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
        cfAccessClientId,
        cfAccessClientSecret,
      },
    });
    if (jsonOutput) {
      console.log(JSON.stringify(history, null, 2));
    } else {
      console.log(formatRevisionTreeAscii(history));
    }
    return;
  }

  if (subcmd === "revoke") {
    const res = await revokeRelaySession({
      target,
      relay: {
        relayUrl,
        hostToken,
        headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
        cfAccessClientId,
        cfAccessClientSecret,
      },
    });
    console.log(
      `[prozen] Revoked remote session "${res.sessionId}". Collaborator links are disabled (history remains pullable; run 'prozen restore ${res.sessionId}' to re-enable).`,
    );
    return;
  }

  if (subcmd === "access") {
    const relayConn = {
      relayUrl,
      hostToken,
      headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
      cfAccessClientId,
      cfAccessClientSecret,
    };
    if (!accessSpecified) {
      const info = await getRelayAccess({ target, relay: relayConn });
      if (jsonOutput) {
        console.log(JSON.stringify(info, null, 2));
      } else {
        console.log(formatAccessPolicySummary(info));
      }
      return;
    }
    const updated = await updateRelayAccess({
      target,
      relay: relayConn,
      hostEmail,
      editors: editorsSpecified ? editors : undefined,
      commenters: commentersSpecified ? commenters : undefined,
      viewers: viewersSpecified ? viewers : undefined,
      addEditors: addEditors.length > 0 ? addEditors : undefined,
      addCommenters: addCommenters.length > 0 ? addCommenters : undefined,
      addViewers: addViewers.length > 0 ? addViewers : undefined,
      removeEmails: removeEmails.length > 0 ? removeEmails : undefined,
      requireToken,
      expiresAt,
      commenterBranches,
      commenterHistory,
      commenterCommentLevel,
      viewerBranches,
      viewerHistory,
      grants: grants.length > 0 ? grants : undefined,
      resetGrants: resetGrants.length > 0 ? resetGrants : undefined,
    });
    if (jsonOutput) {
      console.log(JSON.stringify(updated, null, 2));
    } else {
      console.log(`[prozen] Updated access policy for session "${updated.sessionId}".\n`);
      console.log(formatAccessPolicySummary(updated));
    }
    return;
  }

  if (subcmd === "restore") {
    const res = await restoreRelaySession({
      target,
      expiresAt: expiresAt ?? undefined,
      relay: {
        relayUrl,
        hostToken,
        headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
        cfAccessClientId,
        cfAccessClientSecret,
      },
    });
    console.log(`[prozen] Restored remote session "${res.sessionId}". Collaborator access is re-enabled.`);
    console.log(`  Session URL: ${res.shareUrl}`);
    if (res.editUrl) console.log(`  Editor URL:    ${res.editUrl}`);
    if (res.commentUrl) console.log(`  Commenter URL: ${res.commentUrl}`);
    if (res.viewUrl) console.log(`  Viewer URL:    ${res.viewUrl}`);
    return;
  }
}

async function runRelayAdminSubcommand(argv: string[]): Promise<void> {
  const action = argv[0];
  if (!action || action === "-h" || action === "--help") {
    printHelp(["relay"]);
    return;
  }

  const rest = argv.slice(1);
  if (action === "help") {
    printHelp(["relay", ...rest]);
    return;
  }

  if (rest.includes("-h") || rest.includes("--help")) {
    const providerCandidate = rest.find((tok, idx) => {
      if (tok.startsWith("-")) return false;
      const prev = rest[idx - 1];
      if (prev && prev.startsWith("-") && prev !== "--provider") return false;
      return resolveHelpKey(["relay", action, tok]) !== null;
    });
    if (providerCandidate) {
      printHelp(["relay", action, providerCandidate]);
      return;
    }
    if (resolveHelpKey(["relay", action]) !== null) {
      printHelp(["relay", action]);
      return;
    }
    printHelp(["relay"]);
    return;
  }
  if (action === "config") {
    let url: string | undefined;
    let token: string | undefined;
    let generateToken = false;
    let hostEmail: string | undefined;
    let provider: string | undefined;
    let clear = false;
    let replaceHeaders = false;
    const headers: Record<string, string> = {};
    let cfId: string | undefined;
    let cfSecret: string | undefined;

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      const nextVal = (flag: string) => {
        const v = rest[++i];
        if (!v) throw new Error(`Missing value for ${flag}`);
        return v;
      };
      if (arg === "--url" || arg === "--relay") url = nextVal(arg);
      else if (arg === "--token") token = nextVal(arg);
      else if (arg === "--generate-token") generateToken = true;
      else if (arg === "--host-email") hostEmail = nextVal(arg);
      else if (arg === "--provider") provider = nextVal(arg);
      else if (arg === "-H" || arg === "--header") {
        const [k, v] = parseHeaderSpec(nextVal(arg));
        headers[k] = v;
      } else if (arg === "--replace-headers") replaceHeaders = true;
      else if (arg === "--cf-client-id") cfId = nextVal(arg);
      else if (arg === "--cf-client-secret") cfSecret = nextVal(arg);
      else if (arg === "--clear") clear = true;
      else if (arg === "-h" || arg === "--help") {
        printHelp(["relay", "config"]);
        return;
      } else {
        throw new Error(`Unknown option for "relay config": ${arg}`);
      }
    }

    if (clear) {
      const removed = clearRelayConfig();
      console.log(
        removed
          ? `[prozen] Removed saved relay config (${getRelayConfigPath()}).`
          : `[prozen] No saved relay config found at ${getRelayConfigPath()}.`,
      );
      return;
    }

    if (cfId && cfSecret) {
      headers["CF-Access-Client-Id"] = cfId;
      headers["CF-Access-Client-Secret"] = cfSecret;
    }
    if (generateToken) {
      token = generateRelayToken();
    }

    const hasMutation =
      url !== undefined ||
      token !== undefined ||
      hostEmail !== undefined ||
      provider !== undefined ||
      replaceHeaders ||
      Object.keys(headers).length > 0;

    if (!hasMutation) {
      const current = readRelayConfig();
      if (!current) {
        console.log(`[prozen] No saved relay profile at ${getRelayConfigPath()}.`);
        console.log(`Run: prozen relay config --url <https://...> --token <secret>`);
        return;
      }
      const mode = current.secrets?.mode ?? "json";
      console.log(`Saved relay profile (${getRelayConfigPath()}):`);
      console.log(`  URL:        ${current.relayUrl || "(unset)"}`);
      console.log(
        `  Token:      ${
          mode === "json"
            ? maskSecret(current.hostToken)
            : `managed by ${mode}${current.secrets?.file ? ` (${current.secrets.file})` : ""}`
        }`,
      );
      console.log(`  Host Email: ${current.hostEmail ?? "(unset)"}`);
      console.log(`  Provider:   ${current.provider ?? "(unspecified)"}`);
      console.log(
        `  Secrets:    ${mode}${
          current.secrets?.command ? ` (${current.secrets.command.join(" ")})` : ""
        }`,
      );
      console.log(
        `  Headers:    ${
          current.headers
            ? Object.keys(current.headers).join(", ")
            : mode === "json"
              ? "(none)"
              : `(managed by ${mode})`
        }`,
      );
      return;
    }

    const saved = saveRelayConfig({
      relayUrl: url,
      hostToken: token,
      hostEmail,
      provider,
      headers: Object.keys(headers).length > 0 || replaceHeaders ? headers : undefined,
      replaceHeaders,
    });
    const mode = saved.secrets?.mode ?? "json";
    console.log(`[prozen] Saved relay profile -> ${getRelayConfigPath()} (mode 0600)`);
    console.log(`  URL:        ${saved.relayUrl || "(unset)"}`);
    console.log(
      `  Token:      ${
        generateToken && token
          ? token
          : mode === "json"
            ? maskSecret(saved.hostToken)
            : `managed by ${mode}`
      }`,
    );
    if (saved.hostEmail) console.log(`  Host Email: ${saved.hostEmail}`);
    if (saved.provider) console.log(`  Provider:   ${saved.provider}`);
    if (mode !== "json") console.log(`  Secrets:    ${mode}`);
    if (saved.headers) console.log(`  Headers:    ${Object.keys(saved.headers).join(", ")}`);
    return;
  }

  if (action === "secrets") {
    const sub = rest[0];
    if (!sub || sub === "status") {
      const current = readRelayConfig();
      const mode = current?.secrets?.mode ?? "json";
      const hasPlaintextInJson = Boolean(
        current?.hostToken || (current?.headers && Object.keys(current.headers).length > 0),
      );
      console.log(`Relay secrets configuration (${getRelayConfigPath()}):`);
      console.log(`  Mode:               ${mode}`);
      if (current?.secrets?.file) {
        console.log(`  Secrets file:       ${current.secrets.file}`);
      }
      if (current?.secrets?.ageIdentity) {
        console.log(`  age identity:       ${current.secrets.ageIdentity}`);
      }
      if (current?.secrets?.ageRecipients && current.secrets.ageRecipients.length > 0) {
        console.log(`  age recipients:     ${current.secrets.ageRecipients.join(", ")}`);
      }
      if (current?.secrets?.command && current.secrets.command.length > 0) {
        console.log(`  Injector command:   ${current.secrets.command.join(" ")}`);
      }
      console.log(
        `  Plaintext in JSON:  ${hasPlaintextInJson ? "yes (run 'prozen relay secrets migrate ...' to move out)" : "none"}`,
      );
      if (mode === "json" || mode === "env-file" || mode === "env") {
        const eff = resolveEffectiveRelayConnection();
        console.log(`  Resolved token:     ${maskSecret(eff.hostToken)}`);
        console.log(
          `  Resolved headers:   ${Object.keys(eff.headers).length > 0 ? Object.keys(eff.headers).join(", ") : "(none)"}`,
        );
      }
      return;
    }

    if (sub === "init" || sub === "migrate") {
      const targetRaw = rest[1]?.toLowerCase();
      if (
        !targetRaw ||
        !["env-file", "dotenv", "age", "pass-cli", "exec", "env", "json"].includes(targetRaw)
      ) {
        throw new Error(
          `Usage: prozen relay secrets ${sub} <env-file|age|pass-cli|exec|env|json> [options]`,
        );
      }
      const targetMode = (targetRaw === "dotenv" ? "env-file" : targetRaw) as
        | RelaySecretsMode
        | "pass-cli";

      let file: string | undefined;
      const ageRecipients: string[] = [];
      let ageIdentity: string | undefined;
      let passphrase = false;
      let command: string[] | undefined;
      let passVault: string | undefined;
      let passItem: string | undefined;
      let yes = false;
      let showSecrets = false;

      const args = rest.slice(2);
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        const nextVal = (flag: string) => {
          const v = args[++i];
          if (!v) throw new Error(`Missing value for ${flag}`);
          return v;
        };
        if (arg === "--file" || arg === "--env-file" || arg === "-o") file = nextVal(arg);
        else if (arg === "--recipient" || arg === "-r" || arg === "--age-recipient") {
          ageRecipients.push(nextVal(arg));
        } else if (arg === "--identity" || arg === "-i" || arg === "--age-identity") {
          ageIdentity = nextVal(arg);
        } else if (arg === "--passphrase" || arg === "-p") passphrase = true;
        else if (arg === "--cmd" || arg === "--command") {
          command = nextVal(arg).split(/\s+/).filter(Boolean);
        } else if (arg === "--vault") passVault = nextVal(arg);
        else if (arg === "--item") passItem = nextVal(arg);
        else if (arg === "--yes" || arg === "-y" || arg === "--scrub") yes = true;
        else if (arg === "--show-secrets") showSecrets = true;
        else if (arg === "-h" || arg === "--help") {
          printHelp(["relay", "secrets"]);
          return;
        } else {
          throw new Error(`Unknown option for "relay secrets ${sub}": ${arg}`);
        }
      }

      const res = migrateRelaySecrets({
        targetMode,
        file,
        ageRecipients,
        ageIdentity,
        passphrase,
        command,
        passVault,
        passItem,
        yes,
      });

      if (res.pendingConfirmation) {
        console.log(
          `[prozen-relay] Preparing migration to "${res.preset ?? res.mode}" — existing plaintext secrets were NOT scrubbed yet so you don't lose them.`,
        );
        if (res.templateWritten) {
          console.log(`  Wrote secret reference template -> ${res.templateWritten}`);
        }
        console.log("\n1. Save these secrets in your password manager / vault:");
        const printField = (name: string, envName: string, val: string) => {
          const shown = showSecrets ? val : maskSecret(val);
          console.log(`   • ${name} (${envName}): ${shown}`);
        };
        if (res.secrets.hostToken) {
          printField("host_token", "PROZEN_RELAY_TOKEN", res.secrets.hostToken);
        }
        if (res.secrets.headers["CF-Access-Client-Id"]) {
          printField("cf_client_id", "CF_ACCESS_CLIENT_ID", res.secrets.headers["CF-Access-Client-Id"]);
        }
        if (res.secrets.headers["CF-Access-Client-Secret"]) {
          printField(
            "cf_client_secret",
            "CF_ACCESS_CLIENT_SECRET",
            res.secrets.headers["CF-Access-Client-Secret"],
          );
        }
        if (!showSecrets) {
          console.log("   (Re-run with --show-secrets to print full unmasked values once for copying.)");
        }
        console.log("\n2. Once saved in your vault, re-run with --yes to scrub plaintext secrets from relay.json:");
        const replayFlags = [
          file ? `--file ${file}` : "",
          passVault ? `--vault ${JSON.stringify(passVault)}` : "",
          passItem ? `--item ${JSON.stringify(passItem)}` : "",
          command ? `--cmd ${JSON.stringify(command.join(" "))}` : "",
          "--yes",
        ]
          .filter(Boolean)
          .join(" ");
        console.log(`   prozen relay secrets ${sub} ${targetRaw} ${replayFlags}`);
        return;
      }

      console.log(`[prozen-relay] Configured relay secrets backend: ${res.preset ?? res.mode}`);
      if (res.file) console.log(`  File:            ${res.file}`);
      if (res.command) console.log(`  Injector cmd:    ${res.command.join(" ")}`);
      if (res.scrubbedJson) console.log(`  Plaintext JSON:  scrubbed from ${getRelayConfigPath()}`);
      if (res.removedOldPlaintextEnv) console.log(`  Old .env file:   removed`);
      if (!res.hadExistingSecrets) {
        console.log(
          `\nReady for initial deploy! Next 'prozen relay deploy cloudflare' will use "${res.preset ?? res.mode}" without storing plaintext secrets in relay.json.`,
        );
      } else if (res.mode === "exec") {
        console.log(
          `\nVerify with: prozen relay status  (prozen will automatically run via '${res.command?.join(" ")}')`,
        );
      } else if (res.mode === "env") {
        console.log(
          `\nVerify with: pass-cli run --env-file <secrets.env> -- prozen relay status`,
        );
      } else {
        console.log(`\nVerify with: prozen relay status`);
      }
      return;
    }

    throw new Error(`Unknown "relay secrets" action "${sub}" (expected: status, init, migrate)`);
  }

  if (action === "status") {
    let relayUrl: string | undefined;
    let hostToken: string | undefined;
    const headers: Record<string, string> = {};
    let cfId: string | undefined;
    let cfSecret: string | undefined;

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      const nextVal = (flag: string) => {
        const v = rest[++i];
        if (!v) throw new Error(`Missing value for ${flag}`);
        return v;
      };
      if (arg === "--relay" || arg === "--url") relayUrl = nextVal(arg);
      else if (arg === "--token") hostToken = nextVal(arg);
      else if (arg === "-H" || arg === "--header") {
        const [k, v] = parseHeaderSpec(nextVal(arg));
        headers[k] = v;
      } else if (arg === "--cf-client-id") cfId = nextVal(arg);
      else if (arg === "--cf-client-secret") cfSecret = nextVal(arg);
      else if (arg === "-h" || arg === "--help") {
        printHelp(["relay", "status"]);
        return;
      } else {
        throw new Error(`Unknown option for "relay status": ${arg}`);
      }
    }

    const st = await checkRelayStatus({
      relayUrl,
      hostToken,
      headers: Object.keys(headers).length > 0 ? headers : undefined,
      cfAccessClientId: cfId,
      cfAccessClientSecret: cfSecret,
    });

    console.log(`Relay URL:     ${st.relayUrl || "(not configured)"}`);
    console.log(`Health:        ${st.ok ? `OK (${st.mode})` : `UNREACHABLE / ERROR — ${st.error}`}`);
    console.log(`Host Token:    ${st.hasToken ? "configured" : "missing"}`);
    if (st.provider) console.log(`Provider:      ${st.provider}`);
    if (st.hostEmail) console.log(`Host Email:    ${st.hostEmail}`);
    if (st.headerNames.length > 0) console.log(`Auth Headers:  ${st.headerNames.join(", ")}`);
    if (!st.ok) process.exit(1);
    return;
  }

  if (action === "serve") {
    let port = Number(process.env.PORT || 8787);
    let host = process.env.HOST || "0.0.0.0";
    let dataDir = process.env.PROZEN_DATA_DIR || "./prozen-relay-data";
    let hostSecret = process.env.PROZEN_HOST_SECRET || process.env.PROZEN_RELAY_TOKEN || "";
    let hostEmail = process.env.PROZEN_HOST_EMAIL;
    let s3Endpoint = process.env.PROZEN_S3_ENDPOINT;
    let s3Bucket = process.env.PROZEN_S3_BUCKET;
    let s3Region = process.env.PROZEN_S3_REGION || "us-east-1";
    let s3AccessKey = process.env.PROZEN_S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
    let s3SecretKey = process.env.PROZEN_S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY;
    let s3Prefix = process.env.PROZEN_S3_PREFIX;
    let s3ForcePathStyle = process.env.PROZEN_S3_PATH_STYLE !== "false";
    let oidcIssuer = process.env.PROZEN_OIDC_ISSUER;
    let oidcJwksUri = process.env.PROZEN_OIDC_JWKS_URI;
    let oidcAud = process.env.PROZEN_OIDC_AUD;
    let oidcHeader = process.env.PROZEN_OIDC_HEADER;
    let oidcCookie = process.env.PROZEN_OIDC_COOKIE;
    let cfTeamDomain = process.env.CF_ACCESS_TEAM_DOMAIN;
    let cfAud = process.env.CF_ACCESS_AUD;
    let trustedEmailHeader = process.env.PROZEN_TRUSTED_EMAIL_HEADER;
    let trustedNameHeader = process.env.PROZEN_TRUSTED_NAME_HEADER;

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      const nextVal = (flag: string) => {
        const v = rest[++i];
        if (!v) throw new Error(`Missing value for ${flag}`);
        return v;
      };
      if (arg === "-p" || arg === "--port") port = Number(nextVal(arg));
      else if (arg === "--host") host = nextVal(arg);
      else if (arg === "--data-dir") dataDir = nextVal(arg);
      else if (arg === "--token" || arg === "--host-secret") hostSecret = nextVal(arg);
      else if (arg === "--host-email") hostEmail = nextVal(arg);
      else if (arg === "--s3-endpoint") s3Endpoint = nextVal(arg);
      else if (arg === "--s3-bucket") s3Bucket = nextVal(arg);
      else if (arg === "--s3-region") s3Region = nextVal(arg);
      else if (arg === "--s3-access-key") s3AccessKey = nextVal(arg);
      else if (arg === "--s3-secret-key") s3SecretKey = nextVal(arg);
      else if (arg === "--s3-prefix") s3Prefix = nextVal(arg);
      else if (arg === "--s3-virtual-host") s3ForcePathStyle = false;
      else if (arg === "--oidc-issuer") oidcIssuer = nextVal(arg);
      else if (arg === "--oidc-jwks-uri") oidcJwksUri = nextVal(arg);
      else if (arg === "--oidc-aud") oidcAud = nextVal(arg);
      else if (arg === "--oidc-header") oidcHeader = nextVal(arg);
      else if (arg === "--oidc-cookie") oidcCookie = nextVal(arg);
      else if (arg === "--cf-team-domain") cfTeamDomain = nextVal(arg);
      else if (arg === "--cf-aud") cfAud = nextVal(arg);
      else if (arg === "--trusted-email-header") trustedEmailHeader = nextVal(arg);
      else if (arg === "--trusted-name-header") trustedNameHeader = nextVal(arg);
      else if (arg === "-h" || arg === "--help") {
        printHelp(["relay", "serve"]);
        return;
      } else {
        throw new Error(`Unknown option for "relay serve": ${arg}`);
      }
    }

    if (!hostSecret || hostSecret.length < 16) {
      throw new Error(
        "Missing or too-short host secret (min 16 chars). Pass --token <secret> or set PROZEN_HOST_SECRET.",
      );
    }

    let assets: S3AssetStore | undefined;
    if (s3Endpoint || s3Bucket) {
      if (!s3Endpoint || !s3Bucket || !s3AccessKey || !s3SecretKey) {
        throw new Error(
          "S3 asset storage requires --s3-endpoint, --s3-bucket, --s3-access-key, and --s3-secret-key.",
        );
      }
      assets = new S3AssetStore({
        endpoint: s3Endpoint,
        bucket: s3Bucket,
        region: s3Region,
        accessKeyId: s3AccessKey,
        secretAccessKey: s3SecretKey,
        prefix: s3Prefix,
        forcePathStyle: s3ForcePathStyle,
      });
    }

    const auth: RelayAuthConfig = {
      hostSecret,
      hostEmail,
      cfAccess:
        cfTeamDomain && cfAud ? { teamDomain: cfTeamDomain, aud: cfAud } : undefined,
      oidc:
        oidcIssuer && oidcJwksUri && oidcAud
          ? {
              issuer: oidcIssuer,
              jwksUri: oidcJwksUri,
              audience: oidcAud,
              headerName: oidcHeader,
              cookieName: oidcCookie,
            }
          : undefined,
      trustedProxyAuth: trustedEmailHeader
        ? { emailHeader: trustedEmailHeader, nameHeader: trustedNameHeader }
        : undefined,
    };

    const relayServer = new BunRelayServer({
      port,
      host,
      dataDir: resolve(dataDir),
      assets,
      auth,
      clientAssets: getBundledAssets(),
    });

    const authMode = auth.cfAccess
      ? "Cloudflare Access JWT"
      : auth.oidc
        ? `OIDC JWKS (${auth.oidc.issuer})`
        : auth.trustedProxyAuth
          ? `Trusted Proxy Header (${auth.trustedProxyAuth.emailHeader})`
          : "Capability Tokens";
    const assetMode = assets ? `S3-compatible (${s3Endpoint}/${s3Bucket})` : `Local disk (${resolve(dataDir)}/assets)`;

    console.log(`[prozen-relay] Listening on http://${host}:${relayServer.port}`);
    console.log(`[prozen-relay] Sessions DB:   ${resolve(dataDir)}/sessions/`);
    console.log(`[prozen-relay] Asset store:   ${assetMode}`);
    console.log(`[prozen-relay] Auth mode:     ${authMode}`);

    const shutdown = (sig: string) => {
      console.log(`\n[prozen-relay] Shutting down (${sig})...`);
      relayServer.close();
      process.exit(0);
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    await new Promise(() => {});
  }

  if (action === "deploy" || action === "export") {
    let provider: string | undefined;
    let workerName: string | undefined;
    let bucketName: string | undefined;
    let customDomain: string | undefined;
    let workersDev: boolean | undefined;
    let hostEmail: string | undefined;
    let hostToken: string | undefined;
    let cfTeamDomain: string | undefined;
    let cfAud: string | undefined;
    let cfClientId: string | undefined;
    let cfClientSecret: string | undefined;
    let oidcIssuer: string | undefined;
    let oidcJwksUri: string | undefined;
    let oidcAud: string | undefined;
    let outDir: string | undefined;
    let cliCmd: string[] | undefined;
    let skipBucket = false;
    let skipSecret = false;
    let port: number | undefined;
    let secretsModeOpt: RelaySecretsMode | undefined;
    let secretsFileOpt: string | undefined;
    const ageRecipientsOpt: string[] = [];
    let ageIdentityOpt: string | undefined;
    let secretsCmdOpt: string[] | undefined;

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      const nextVal = (flag: string) => {
        const v = rest[++i];
        if (!v) throw new Error(`Missing value for ${flag}`);
        return v;
      };
      if (arg === "--provider") provider = nextVal(arg);
      else if (arg === "--name" || arg === "--worker-name") workerName = nextVal(arg);
      else if (arg === "--bucket") bucketName = nextVal(arg);
      else if (arg === "--domain") customDomain = nextVal(arg);
      else if (arg === "--no-workers-dev") workersDev = false;
      else if (arg === "--workers-dev") workersDev = true;
      else if (arg === "--host-email") hostEmail = nextVal(arg);
      else if (arg === "--token") hostToken = nextVal(arg);
      else if (arg === "--cf-team-domain") cfTeamDomain = nextVal(arg);
      else if (arg === "--cf-aud") cfAud = nextVal(arg);
      else if (arg === "--cf-client-id") cfClientId = nextVal(arg);
      else if (arg === "--cf-client-secret") cfClientSecret = nextVal(arg);
      else if (arg === "--oidc-issuer") oidcIssuer = nextVal(arg);
      else if (arg === "--oidc-jwks-uri") oidcJwksUri = nextVal(arg);
      else if (arg === "--oidc-aud") oidcAud = nextVal(arg);
      else if (arg === "--out-dir" || arg === "-o") outDir = nextVal(arg);
      else if (arg === "--cli") cliCmd = nextVal(arg).split(/\s+/).filter(Boolean);
      else if (arg === "--skip-bucket") skipBucket = true;
      else if (arg === "--skip-secret") skipSecret = true;
      else if (arg === "--port" || arg === "-p") port = Number(nextVal(arg));
      else if (arg === "--secrets-mode") {
        const raw = nextVal(arg).toLowerCase();
        const mapped = raw === "dotenv" ? "env-file" : raw;
        if (!["json", "env-file", "age", "exec", "env"].includes(mapped)) {
          throw new Error(`Invalid --secrets-mode "${raw}" (expected: json, env-file, age, exec, env)`);
        }
        secretsModeOpt = mapped as RelaySecretsMode;
      } else if (arg === "--secrets-file") secretsFileOpt = resolve(nextVal(arg));
      else if (arg === "--age-recipient") ageRecipientsOpt.push(nextVal(arg));
      else if (arg === "--age-identity") ageIdentityOpt = resolve(nextVal(arg));
      else if (arg === "--secrets-cmd") secretsCmdOpt = nextVal(arg).split(/\s+/).filter(Boolean);
      else if (arg === "-h" || arg === "--help") {
        printHelp(provider ? ["relay", action, provider] : ["relay", action]);
        return;
      } else if (!arg.startsWith("-") && !provider) {
        provider = arg;
      } else {
        throw new Error(`Unknown option for "relay ${action}": ${arg}`);
      }
    }

    const chosen = (provider || (action === "deploy" ? "cloudflare" : "")).toLowerCase();

    if (action === "deploy") {
      if (chosen !== "cloudflare") {
        throw new Error(
          `Unsupported deploy provider "${chosen}". Supported: cloudflare (or use 'prozen relay export docker --out-dir ./relay-docker' for self-hosted Docker/VPS).`,
        );
      }
      const secretsOverride: RelaySecretsConfig | undefined = secretsModeOpt
        ? {
            mode: secretsModeOpt,
            file: secretsFileOpt,
            ageIdentity: ageIdentityOpt,
            ageRecipients: ageRecipientsOpt.length > 0 ? ageRecipientsOpt : undefined,
            command: secretsCmdOpt,
          }
        : undefined;

      const res = deployCloudflareRelay({
        workerName,
        bucketName,
        customDomain,
        workersDev,
        hostEmail,
        hostToken,
        cfAccessTeamDomain: cfTeamDomain,
        cfAccessAud: cfAud,
        cfAccessClientId: cfClientId,
        cfAccessClientSecret: cfClientSecret,
        oidcIssuer,
        oidcJwksUri,
        oidcAud,
        secrets: secretsOverride,
        outDir,
        cliCmd,
        skipBucket,
        skipSecret,
        onLog: (line) => console.error(`[prozen-relay] ${line}`),
      });

      console.log(`[prozen-relay] Deployed Cloudflare Worker "${res.workerName}" (R2 bucket: ${res.bucketName})`);
      if (res.relayUrl) console.log(`  Relay URL:    ${res.relayUrl}`);
      const tokenNote =
        res.secretsMode === "exec" || res.secretsMode === "env"
          ? res.generatedNewToken
            ? `${res.hostToken} (newly generated — NOT written to relay.json; save as PROZEN_RELAY_TOKEN in your vault!)`
            : `${maskSecret(res.hostToken)} (managed by ${res.secretsMode})`
          : res.generatedNewToken
            ? `${res.hostToken} (newly generated & saved via ${res.secretsMode})`
            : `${maskSecret(res.hostToken)} (saved via ${res.secretsMode})`;
      console.log(`  Host Token:   ${tokenNote}`);
      console.log(`  Saved config: ${getRelayConfigPath()}`);
      if (res.outDir) console.log(`  Bundle dir:   ${res.outDir}`);
      console.log(`\nNext: run 'prozen publish paper.qmd --with-tokens' (or '--editors a@b.edu' with Zero Trust Access).`);
      return;
    }

    // `prozen relay export <cloudflare|docker> --out-dir <dir>`
    const targetDir = outDir || (chosen === "docker" ? "./prozen-relay-docker" : "./prozen-relay-cf");
    if (chosen === "cloudflare") {
      const exported = materializeCloudflareDeployDir(targetDir, {
        workerName,
        bucketName,
        customDomain,
        workersDev,
        hostEmail,
        cfAccessTeamDomain: cfTeamDomain,
        cfAccessAud: cfAud,
        oidcIssuer,
        oidcJwksUri,
        oidcAud,
      });
      console.log(`[prozen-relay] Exported standalone Cloudflare bundle -> ${exported.dir}`);
      for (const f of exported.files) console.log(`  • ${f}`);
      console.log(`\nDeploy from that directory with: cd ${exported.dir} && wrangler deploy  (or: npx wrangler deploy)`);
      return;
    }

    if (chosen === "docker") {
      const exported = exportDockerRelay({
        outDir: targetDir,
        domain: customDomain,
        port,
      });
      console.log(`[prozen-relay] Exported self-hosted Docker + Caddy bundle -> ${exported.dir}`);
      for (const f of exported.files) console.log(`  • ${f}`);
      return;
    }

    throw new Error(
      `Usage: prozen relay export <cloudflare|docker> --out-dir <dir> (got "${chosen || "(missing)"}")`,
    );
  }

  if (action === "reset" || action === "purge") {
    let yes = false;
    let session: string | undefined;
    let keepLocal = false;
    let relayUrl: string | undefined;
    let hostToken: string | undefined;
    const headers: Record<string, string> = {};
    let cfClientId: string | undefined;
    let cfClientSecret: string | undefined;

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      const nextVal = (flag: string) => {
        const v = rest[++i];
        if (!v) throw new Error(`Missing value for ${flag}`);
        return v;
      };
      if (arg === "--yes" || arg === "-y") yes = true;
      else if (arg === "--session") session = nextVal(arg);
      else if (arg === "--keep-local") keepLocal = true;
      else if (arg === "--relay" || arg === "--url") relayUrl = nextVal(arg);
      else if (arg === "--token") hostToken = nextVal(arg);
      else if (arg === "-H" || arg === "--header") {
        const [k, v] = parseHeaderSpec(nextVal(arg));
        headers[k] = v;
      } else if (arg === "--cf-client-id") cfClientId = nextVal(arg);
      else if (arg === "--cf-client-secret") cfClientSecret = nextVal(arg);
      else if (arg === "-h" || arg === "--help") {
        printHelp(["relay", "reset"]);
        return;
      } else if (!arg.startsWith("-") && !session) {
        session = arg;
      } else {
        throw new Error(`Unknown option for "relay ${action}": ${arg}`);
      }
    }

    const res = await resetRelayData({
      yes,
      session,
      keepLocal,
      relay: {
        relayUrl,
        hostToken,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        cfAccessClientId: cfClientId,
        cfAccessClientSecret: cfClientSecret,
      },
      onLog: (line) => console.error(`[prozen-relay] ${line}`),
    });

    if (res.dryRun) {
      console.log(
        `[prozen-relay] Dry run — nothing was deleted on ${res.relayUrl}. Planned reset:`,
      );
      if (res.scope === "session") {
        console.log(`  • Purge session history, branches, and comments: ${res.targetSessions.join(", ")}`);
        console.log(`  • Keep shared asset blobs untouched (single-session purge)`);
      } else {
        console.log(
          `  • Purge ${res.targetSessions.length} session(s) (revision history, branches, comments)${
            res.targetSessions.length > 0 ? `: ${res.targetSessions.join(", ")}` : ""
          }`,
        );
        console.log(`  • Delete all stored Pass-1 assets & session index objects in R2 / asset store`);
      }
      if (!keepLocal) {
        console.log(`  • Remove matching entries from local published.json`);
      }
      console.log("\nKept intact (no re-setup needed):");
      console.log(`  • Worker deployment, custom domain, private R2 bucket, PROZEN_HOST_SECRET`);
      console.log(`  • Cloudflare Zero Trust Access application, policies, & Service Token`);
      console.log(`  • Local relay profile & secrets config (${getRelayConfigPath()})`);
      for (const w of res.warnings) console.warn(`  Warning: ${w}`);
      console.log("\nRe-run with --yes to execute:");
      console.log(
        `  prozen relay reset --yes${session ? ` --session ${session}` : ""}${keepLocal ? " --keep-local" : ""}`,
      );
      return;
    }

    console.log(`[prozen-relay] Reset complete on ${res.relayUrl}:`);
    console.log(`  Purged sessions: ${res.purgedSessions}`);
    if (res.scope === "all") {
      console.log(`  Purged assets:   ${res.purgedAssets}`);
    }
    if (!keepLocal) {
      console.log(`  Cleared local:   ${res.removedLocalEntries} published.json record(s)`);
    }
    for (const w of res.warnings) {
      console.warn(`  WARNING: ${w}`);
    }
    console.log(
      "\nWorker, R2 bucket, Zero Trust Access, and local relay config are intact — ready for fresh 'prozen publish'.",
    );
    return;
  }

  if (action === "destroy") {
    let provider: string | undefined;
    let workerName: string | undefined;
    let bucketName: string | undefined;
    let yes = false;
    let keepBucket = false;
    let keepConfig = false;
    let relayUrl: string | undefined;
    let hostToken: string | undefined;
    const headers: Record<string, string> = {};
    let cfClientId: string | undefined;
    let cfClientSecret: string | undefined;
    let cliCmd: string[] | undefined;

    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      const nextVal = (flag: string) => {
        const v = rest[++i];
        if (!v) throw new Error(`Missing value for ${flag}`);
        return v;
      };
      if (arg === "--provider") provider = nextVal(arg);
      else if (arg === "--name" || arg === "--worker-name") workerName = nextVal(arg);
      else if (arg === "--bucket") bucketName = nextVal(arg);
      else if (arg === "--yes" || arg === "-y") yes = true;
      else if (arg === "--keep-bucket") keepBucket = true;
      else if (arg === "--keep-config") keepConfig = true;
      else if (arg === "--relay" || arg === "--url") relayUrl = nextVal(arg);
      else if (arg === "--token") hostToken = nextVal(arg);
      else if (arg === "-H" || arg === "--header") {
        const [k, v] = parseHeaderSpec(nextVal(arg));
        headers[k] = v;
      } else if (arg === "--cf-client-id") cfClientId = nextVal(arg);
      else if (arg === "--cf-client-secret") cfClientSecret = nextVal(arg);
      else if (arg === "--cli") cliCmd = nextVal(arg).split(/\s+/).filter(Boolean);
      else if (arg === "-h" || arg === "--help") {
        printHelp(provider ? ["relay", "destroy", provider] : ["relay", "destroy"]);
        return;
      } else if (!arg.startsWith("-") && !provider) {
        provider = arg;
      } else {
        throw new Error(`Unknown option for "relay destroy": ${arg}`);
      }
    }

    const chosen = (provider || "cloudflare").toLowerCase();
    if (chosen !== "cloudflare") {
      throw new Error(
        `Unsupported destroy provider "${chosen}". Supported: cloudflare (for self-hosted relays, stop 'prozen relay serve' with Ctrl+C or run 'docker compose down').`,
      );
    }

    const res = await destroyCloudflareRelay({
      workerName,
      bucketName,
      yes,
      keepBucket,
      keepConfig,
      relay: {
        relayUrl,
        hostToken,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        cfAccessClientId: cfClientId,
        cfAccessClientSecret: cfClientSecret,
      },
      cliCmd,
      onLog: (line) => console.error(`[prozen-relay] ${line}`),
    });

    if (res.dryRun) {
      console.log("[prozen-relay] Dry run — no Cloudflare resources were deleted. Planned teardown:");
      console.log(`  • Delete Worker + SQLite Durable Objects: ${res.workerName}`);
      if (!keepBucket) {
        console.log(`  • Purge objects & delete private R2 bucket: ${res.bucketName}`);
      } else {
        console.log(`  • Keep R2 bucket: ${res.bucketName} (--keep-bucket)`);
      }
      if (!keepConfig) {
        console.log(`  • Clear local relay profile (${getRelayConfigPath()}) and matching published.json entries`);
      } else {
        console.log(`  • Keep local relay config (--keep-config)`);
      }
      console.log("\nRe-run with --yes to confirm and execute teardown:");
      const extraFlags = [
        workerName ? `--name ${workerName}` : "",
        bucketName ? `--bucket ${bucketName}` : "",
        keepBucket ? "--keep-bucket" : "",
        keepConfig ? "--keep-config" : "",
      ]
        .filter(Boolean)
        .join(" ");
      console.log(`  prozen relay destroy cloudflare --yes${extraFlags ? ` ${extraFlags}` : ""}`);
      return;
    }

    console.log(
      `[prozen-relay] Worker "${res.workerName}": ${res.workerAlreadyMissing ? "already absent" : "deleted (stopped serving)"}`,
    );
    if (!keepBucket) {
      if (res.purgedObjects > 0) {
        console.log(`  Purged R2 objects: ${res.purgedObjects}`);
      }
      if (res.bucketDeleted) {
        console.log(
          `  R2 bucket "${res.bucketName}": ${res.bucketAlreadyMissing ? "already absent" : "deleted"}`,
        );
      } else if (res.bucketWarning) {
        console.warn(`  WARNING: ${res.bucketWarning}`);
      }
    }
    if (!keepConfig) {
      console.log(
        `  Local config: ${res.configCleared ? `cleared ${getRelayConfigPath()}` : "no saved relay.json found"}` +
          (res.removedPublishedSessions > 0
            ? ` (removed ${res.removedPublishedSessions} published session record(s))`
            : ""),
      );
    }
    console.log(
      "\nNote: If you created a Cloudflare Zero Trust Access Application or Service Token in the Dashboard, delete those separately under Zero Trust -> Access controls.",
    );
    return;
  }

  throw new Error(
    `Unknown relay subcommand: "${action}" (expected: config, status, secrets, serve, deploy, reset, destroy, export)`,
  );
}

function needsRelaySecrets(rawArgv: string[]): boolean {
  const first = rawArgv[0];
  if (
    !first ||
    first === "__complete" ||
    first === "completion" ||
    first === "completions" ||
    rawArgv.includes("-h") ||
    rawArgv.includes("--help")
  ) {
    return false;
  }
  if (["publish", "update", "pull", "log", "access", "revoke", "restore", "ls", "list"].includes(first)) {
    return true;
  }
  if (first === "relay") {
    const sub = rawArgv[1];
    return Boolean(sub && ["status", "reset", "purge", "destroy", "deploy"].includes(sub));
  }
  return false;
}

function maybeReexecWithSecretInjector(rawArgv: string[]): boolean {
  if (process.env.PROZEN_SECRETS_INJECTED === "1") return false;
  if (process.env.PROZEN_RELAY_TOKEN) return false;
  if (!needsRelaySecrets(rawArgv)) return false;

  const saved = readRelayConfig();
  if (saved?.secrets?.mode !== "exec" || !saved.secrets.command || saved.secrets.command.length === 0) {
    return false;
  }

  const scriptArg = process.argv[1];
  const isScriptRun =
    typeof scriptArg === "string" &&
    /\.(?:ts|tsx|js|mjs|cjs)$/i.test(scriptArg) &&
    !scriptArg.startsWith("/$bunfs/") &&
    scriptArg !== process.execPath;

  const selfCmd = isScriptRun
    ? [process.execPath, scriptArg, ...rawArgv]
    : [process.execPath, ...rawArgv];

  const proc = Bun.spawnSync([...saved.secrets.command, ...selfCmd], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: { ...process.env, PROZEN_SECRETS_INJECTED: "1" },
  });
  process.exit(proc.exitCode);
  return true;
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const first = rawArgv[0];
  if (first === "__complete") {
    const out = runCompleteCommand(rawArgv.slice(1));
    process.stdout.write(`${out}\n`);
    return;
  }
  if (first === "completion" || first === "completions") {
    const rest = rawArgv.slice(1);
    if (rest.length === 0 || rest.includes("-h") || rest.includes("--help")) {
      printHelp(["completion"]);
      return;
    }
    const shell = rest[0]!.toLowerCase();
    if (!isSupportedShell(shell)) {
      throw new Error(
        `Unsupported shell "${rest[0]}". Expected one of: ${SUPPORTED_SHELLS.join(", ")}.`,
      );
    }
    process.stdout.write(generateCompletionScript(shell));
    return;
  }
  if (maybeReexecWithSecretInjector(rawArgv)) {
    return;
  }
  if (first === "help") {
    printHelp(rawArgv.slice(1));
    return;
  }
  if (first === "relay") {
    await runRelayAdminSubcommand(rawArgv.slice(1));
    return;
  }
  if (
    first === "publish" ||
    first === "update" ||
    first === "ls" ||
    first === "list" ||
    first === "pull" ||
    first === "log" ||
    first === "access" ||
    first === "revoke" ||
    first === "restore"
  ) {
    await runRelaySubcommand(first, rawArgv.slice(1));
    return;
  }

  let args: CliArgs;
  try {
    args = parseCliArgs(rawArgv);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const resolvedTarget = resolveCliTargetMode(args);
  if (resolvedTarget.kind === "project") {
    await runProjectPreview(args, resolvedTarget.project, resolvedTarget.initialRoute);
    return;
  }

  const docDir = dirname(args.docPath);
  pruneStaleShadowFiles(docDir);

  if (args.fullRender) {
    console.log(
      args.renderCmd
        ? `[prozen] Running full render command: ${args.renderCmd}`
        : `[prozen] Running full Quarto render on ${args.docPath}...`,
    );
    const fullRes = await runFullQuartoRender({
      rootPath: args.docPath,
      renderCmd: args.renderCmd,
      quartoBin: args.quartoBin,
      extraQuartoArgs: args.extraQuartoArgs,
      onLog: (line) => console.error(`[quarto] ${line}`),
    });
    console.log(`[prozen] Full render complete in ${fullRes.durationMs} ms`);
  }

  let activeCleanupPaths: string[] = [];

  console.log(
    args.reuseHtmlPath
      ? `[prozen] Reusing rendered HTML: ${args.reuseHtmlPath}`
      : args.forceRender
        ? `[prozen] Running fresh Pass-1 Quarto render on ${args.docPath}...`
        : `[prozen] Preparing Pass-1 preview for ${args.docPath}...`,
  );

  const pass1 = await runQuartoPass1({
    rootPath: args.docPath,
    luaFilterContent: LUA_FILTER_SOURCE,
    extraQuartoArgs: args.extraQuartoArgs,
    quartoBin: args.quartoBin,
    cacheLoc: args.cacheLoc,
    useCache: args.useCache,
    forceRender: args.forceRender,
    reuseHtmlPath: args.reuseHtmlPath,
    onLog: (line) => console.error(`[quarto] ${line}`),
  });
  activeCleanupPaths = pass1.cleanupPaths;

  const manifest = extractManifest(pass1.shadow, pass1.htmlContent, pass1.sidecar);
  const initialPatches =
    pass1.fromCache || Boolean(args.reuseHtmlPath)
      ? findModifiedQmdFilesSince(pass1.shadow.watchedQmdFiles, pass1.renderedAtMs).map((m) => ({
          file: toPosixRel(pass1.shadow.docDir, m.absPath),
          content: m.content,
        }))
      : [];

  console.log(
    (pass1.fromCache
      ? `[prozen] Loaded cached Pass 1 in ${pass1.durationMs} ms (use --render to force a fresh Pass 1)`
      : `[prozen] Pass 1 complete in ${pass1.durationMs} ms`) +
      ` (${pass1.shadow.watchedQmdFiles.length} .qmd, ${Object.keys(manifest.cells).length} cells, ` +
      `${Object.keys(manifest.inlines).length} inlines, ${Object.keys(manifest.xrefs).length} xrefs, ` +
      `${Object.keys(manifest.citations).length} citations)` +
      (initialPatches.length > 0 ? ` — queuing ${initialPatches.length} modified file(s)` : ""),
  );

  const createServer = (bindPort: number) =>
    new ProzenServer({
      port: bindPort,
      host: args.host,
      htmlContent: pass1.htmlContent,
      manifest,
      cacheDir: pass1.cacheDir,
      serveRoot: pass1.shadow.serveRoot,
      initialPatches,
      watchedFiles: pass1.shadow.watchedFiles,
      watchedQmdFiles: pass1.shadow.watchedQmdFiles,
      watchedBibFiles: pass1.shadow.watchedBibFiles,
      browserEdit: args.browserEdit,
      assets: getBundledAssets(),
      onLog: (msg) => console.error(`[prozen] ${msg}`),
      onFullRender: async () => {
        console.log(
          args.renderCmd
            ? `[prozen] Background full render started: ${args.renderCmd}`
            : `[prozen] Background full Quarto render started on ${args.docPath}...`,
        );
        const res = await runFullQuartoRender({
          rootPath: args.docPath,
          renderCmd: args.renderCmd,
          quartoBin: args.quartoBin,
          extraQuartoArgs: args.extraQuartoArgs,
          onLog: (line) => console.error(`[quarto] ${line}`),
        });
        console.log(`[prozen] Full render complete in ${res.durationMs} ms`);
        return res;
      },
      onResync: async () => {
        console.log("[prozen] Background Pass-1 re-sync started...");
        const next = await runQuartoPass1({
          rootPath: args.docPath,
          luaFilterContent: LUA_FILTER_SOURCE,
          extraQuartoArgs: args.extraQuartoArgs,
          quartoBin: args.quartoBin,
          cacheLoc: args.cacheLoc,
          useCache: args.useCache,
          forceRender: true,
          onLog: (line) => console.error(`[quarto] ${line}`),
        });
        const prevCleanup = activeCleanupPaths;
        activeCleanupPaths = next.cleanupPaths;
        // Clean up superseded shadow HTML/_files or old temp cacheDir
        cleanupPathsList(prevCleanup);

        const nextManifest = extractManifest(next.shadow, next.htmlContent, next.sidecar);
        registerSession({
          port: server.port,
          pid: process.pid,
          rootFile: args.docPath,
          docDir: next.shadow.docDir,
          projectDir: next.shadow.projectDir,
          watchedFiles: next.shadow.watchedFiles,
          startedAt: new Date().toISOString(),
        });
        console.log(`[prozen] Re-sync complete in ${next.durationMs} ms`);
        return {
          htmlContent: next.htmlContent,
          manifest: nextManifest,
          cacheDir: next.cacheDir,
          serveRoot: next.shadow.serveRoot,
          watchedFiles: next.shadow.watchedFiles,
          watchedQmdFiles: next.shadow.watchedQmdFiles,
          watchedBibFiles: next.shadow.watchedBibFiles,
        };
      },
    });

  let server: ProzenServer;
  try {
    server = createServer(args.port);
  } catch (err) {
    if (!args.portExplicit) {
      console.log(`[prozen] Default port ${args.port} is in use; selecting a free port...`);
      server = createServer(0);
    } else {
      throw err;
    }
  }

  registerSession({
    port: server.port,
    pid: process.pid,
    rootFile: args.docPath,
    docDir: pass1.shadow.docDir,
    projectDir: pass1.shadow.projectDir,
    watchedFiles: pass1.shadow.watchedFiles,
    startedAt: new Date().toISOString(),
  });

  console.log(
    `[prozen] Live preview ready at ${server.url}` +
      (args.browserEdit ? " (in-browser CRDT editing enabled; use --no-edit for preview-only)" : " (preview-only mode)"),
  );
  console.log(`[prozen] Watching ${pass1.shadow.watchedFiles.length} file(s). Press Ctrl+C to stop.`);

  if (args.openBrowser) {
    openUrlInBrowser(server.url);
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[prozen] Shutting down (${signal})...`);
    server.close();
    unregisterSession(args.docPath);
    cleanupPathsList(activeCleanupPaths);
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

async function runProjectPreview(
  args: CliArgs,
  initialProject: QuartoProjectInfo,
  initialRoute?: string,
): Promise<void> {
  let project = initialProject;
  const sessionKeyPath = project.configPath ?? project.projectDir;

  if (args.fullRender) {
    console.log(
      args.renderCmd
        ? `[prozen] Running full render command: ${args.renderCmd}`
        : `[prozen] Running full Quarto project render on ${project.projectDir}...`,
    );
    const fullRes = await runFullQuartoProjectRender({
      projectDir: project.projectDir,
      renderCmd: args.renderCmd,
      quartoBin: args.quartoBin,
      extraQuartoArgs: args.extraQuartoArgs,
      onLog: (line) => console.error(`[quarto] ${line}`),
    });
    console.log(`[prozen] Full project render complete in ${fullRes.durationMs} ms`);
  }

  console.log(
    args.reuseSiteDir
      ? `[prozen] Reusing rendered Quarto ${project.projectType} site: ${args.reuseSiteDir}`
      : args.forceRender
        ? `[prozen] Running fresh Pass-1 Quarto ${project.projectType} render on ${project.projectDir}...`
        : `[prozen] Preparing Pass-1 ${project.projectType} preview for ${project.projectDir}...`,
  );

  let activeCleanupPaths: string[] = [];
  const buildPagesRuntime = (
    pass1: Awaited<ReturnType<typeof runQuartoProjectPass1>>,
  ): Record<string, ProjectPageRuntime> => {
    const manifests = extractProjectManifests(
      pass1.projectShadow,
      pass1.pagesHtml,
      pass1.sidecars,
    );
    const pages: Record<string, ProjectPageRuntime> = {};
    for (const route of pass1.projectShadow.pageOrder) {
      const entry = pass1.projectShadow.pages[route]!;
      const htmlContent = pass1.pagesHtml[route]!;
      const manifest = manifests[route]!;
      pages[route] = {
        route,
        sourceFile: entry.sourceFile,
        htmlContent,
        manifest,
      };
    }
    return pages;
  };

  let currentPass1 = await runQuartoProjectPass1({
    project,
    luaFilterContent: LUA_FILTER_SOURCE,
    extraQuartoArgs: args.extraQuartoArgs,
    quartoBin: args.quartoBin,
    useCache: args.useCache,
    forceRender: args.forceRender,
    reuseSiteDir: args.reuseSiteDir,
    onLog: (line) => console.error(`[quarto] ${line}`),
  });
  activeCleanupPaths = currentPass1.cleanupPaths;

  let pagesRuntime = buildPagesRuntime(currentPass1);
  const defaultRoute = currentPass1.projectShadow.defaultRoute;
  const landingRoute =
    initialRoute && initialRoute in pagesRuntime ? initialRoute : defaultRoute;
  const defaultPage = pagesRuntime[defaultRoute]!;

  const initialPatches =
    currentPass1.fromCache || Boolean(args.reuseSiteDir)
      ? findModifiedQmdFilesSince(
          currentPass1.projectShadow.watchedQmdFiles,
          currentPass1.renderedAtMs,
        ).map((m) => ({
          file: toPosixRel(project.projectDir, m.absPath),
          content: m.content,
        }))
      : [];

  console.log(
    (currentPass1.fromCache
      ? `[prozen] Loaded cached ${project.projectType} Pass 1 in ${currentPass1.durationMs} ms (use --render to force a fresh Pass 1)`
      : `[prozen] ${project.projectType} Pass 1 complete in ${currentPass1.durationMs} ms`) +
      ` (${currentPass1.projectShadow.pageOrder.length} page(s), ${currentPass1.projectShadow.watchedQmdFiles.length} .qmd file(s))` +
      (initialPatches.length > 0 ? ` — queuing ${initialPatches.length} modified file(s)` : ""),
  );

  const createServer = (bindPort: number) =>
    new ProzenServer({
      port: bindPort,
      host: args.host,
      htmlContent: defaultPage.htmlContent,
      manifest: defaultPage.manifest,
      pages: pagesRuntime,
      defaultRoute,
      siteDir: currentPass1.siteDir,
      serveRoot: currentPass1.projectShadow.serveRoot,
      initialPatches,
      watchedFiles: currentPass1.projectShadow.watchedFiles,
      watchedQmdFiles: currentPass1.projectShadow.watchedQmdFiles,
      watchedBibFiles: currentPass1.projectShadow.watchedBibFiles,
      browserEdit: args.browserEdit,
      assets: getBundledAssets(),
      onLog: (msg) => console.error(`[prozen] ${msg}`),
      onFullRender: async () => {
        console.log(
          args.renderCmd
            ? `[prozen] Background full project render started: ${args.renderCmd}`
            : `[prozen] Background full Quarto project render started on ${project.projectDir}...`,
        );
        const res = await runFullQuartoProjectRender({
          projectDir: project.projectDir,
          renderCmd: args.renderCmd,
          quartoBin: args.quartoBin,
          extraQuartoArgs: args.extraQuartoArgs,
          onLog: (line) => console.error(`[quarto] ${line}`),
        });
        console.log(`[prozen] Full project render complete in ${res.durationMs} ms`);
        return res;
      },
      onResync: async (req) => {
        const refreshedProject =
          inspectQuartoProject(project.projectDir, { quartoBin: args.quartoBin }) ?? project;
        project = refreshedProject;

        // Incremental single-page resync when requested for a known page and fullProject is not forced
        if (req?.page && !req.fullProject && req.page in pagesRuntime) {
          console.log(`[prozen] Incremental Pass-1 re-sync started for ${req.page}...`);
          const pageRes = await runQuartoProjectPageResync(project, req.page, {
            luaFilterContent: LUA_FILTER_SOURCE,
            siteDir: currentPass1.siteDir,
            useCache: args.useCache,
            quartoBin: args.quartoBin,
            extraQuartoArgs: args.extraQuartoArgs,
            onLog: (line) => console.error(`[quarto] ${line}`),
          });
          currentPass1.pagesHtml[req.page] = pageRes.htmlContent;
          currentPass1.sidecars[req.page] = pageRes.sidecar;
          currentPass1.projectShadow.pages[req.page] = pageRes.pageEntry;
          pagesRuntime = buildPagesRuntime(currentPass1);
          const defPage = pagesRuntime[currentPass1.projectShadow.defaultRoute]!;
          console.log(`[prozen] Incremental re-sync of ${req.page} complete in ${pageRes.durationMs} ms`);
          return {
            htmlContent: defPage.htmlContent,
            manifest: defPage.manifest,
            pages: pagesRuntime,
            defaultRoute: currentPass1.projectShadow.defaultRoute,
            siteDir: currentPass1.siteDir,
            serveRoot: currentPass1.projectShadow.serveRoot,
            watchedFiles: currentPass1.projectShadow.watchedFiles,
            watchedQmdFiles: currentPass1.projectShadow.watchedQmdFiles,
            watchedBibFiles: currentPass1.projectShadow.watchedBibFiles,
            resyncedPage: req.page,
          };
        }

        console.log(`[prozen] Full project Pass-1 re-sync started...`);
        const next = await runQuartoProjectPass1({
          project,
          luaFilterContent: LUA_FILTER_SOURCE,
          extraQuartoArgs: args.extraQuartoArgs,
          quartoBin: args.quartoBin,
          useCache: args.useCache,
          forceRender: true,
          onLog: (line) => console.error(`[quarto] ${line}`),
        });
        const prevCleanup = activeCleanupPaths;
        activeCleanupPaths = next.cleanupPaths;
        cleanupPathsList(prevCleanup);

        currentPass1 = next;
        pagesRuntime = buildPagesRuntime(next);
        const defPage = pagesRuntime[next.projectShadow.defaultRoute]!;
        registerSession({
          port: server.port,
          pid: process.pid,
          rootFile: sessionKeyPath,
          docDir: project.projectDir,
          projectDir: project.projectDir,
          watchedFiles: next.projectShadow.watchedFiles,
          startedAt: new Date().toISOString(),
        });
        console.log(`[prozen] Project re-sync complete in ${next.durationMs} ms`);
        return {
          htmlContent: defPage.htmlContent,
          manifest: defPage.manifest,
          pages: pagesRuntime,
          defaultRoute: next.projectShadow.defaultRoute,
          siteDir: next.siteDir,
          serveRoot: next.projectShadow.serveRoot,
          watchedFiles: next.projectShadow.watchedFiles,
          watchedQmdFiles: next.projectShadow.watchedQmdFiles,
          watchedBibFiles: next.projectShadow.watchedBibFiles,
        };
      },
    });

  let server: ProzenServer;
  try {
    server = createServer(args.port);
  } catch (err) {
    if (!args.portExplicit) {
      console.log(`[prozen] Default port ${args.port} is in use; selecting a free port...`);
      server = createServer(0);
    } else {
      throw err;
    }
  }

  registerSession({
    port: server.port,
    pid: process.pid,
    rootFile: sessionKeyPath,
    docDir: project.projectDir,
    projectDir: project.projectDir,
    watchedFiles: currentPass1.projectShadow.watchedFiles,
    startedAt: new Date().toISOString(),
  });

  const openUrl = landingRoute === "index.html" ? server.url : `${server.url}/${landingRoute}`;
  console.log(
    `[prozen] Live ${project.projectType} preview ready at ${openUrl}` +
      (args.browserEdit
        ? " (in-browser CRDT editing enabled; use --no-edit for preview-only)"
        : " (preview-only mode)"),
  );
  console.log(
    `[prozen] Serving ${currentPass1.projectShadow.pageOrder.length} page(s), watching ${currentPass1.projectShadow.watchedFiles.length} file(s). Press Ctrl+C to stop.`,
  );

  if (args.openBrowser) {
    openUrlInBrowser(openUrl);
  }

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[prozen] Shutting down (${signal})...`);
    server.close();
    unregisterSession(sessionKeyPath);
    cleanupPathsList(activeCleanupPaths);
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[prozen] Fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
