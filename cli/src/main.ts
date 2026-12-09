#!/usr/bin/env bun
import { basename, dirname, extname, join, resolve } from "node:path";
import { getBundledAssets, LUA_FILTER_SOURCE } from "./assets.ts";
import { registerSession, unregisterSession } from "./lockfile.ts";
import { extractManifest } from "./manifest.ts";
import {
  cleanupPathsList,
  pruneStaleShadowFiles,
  runQuartoPass1,
} from "./quarto.ts";
import { ProzenServer } from "./server.ts";

const VERSION = "0.1.0";

interface CliArgs {
  docPath: string;
  port: number;
  host: string;
  openBrowser: boolean;
  reuseHtmlPath?: string;
  quartoBin: string;
  extraQuartoArgs: string[];
}

function printHelp(): void {
  console.log(`prozen v${VERSION} — Fast keystroke-level live prose previewer for Quarto HTML

Usage:
  prozen <document.qmd> [options] [-- <quarto render args...>]

Options:
  -p, --port <port>          Port to bind on (default: auto-select free port)
      --host <host>          Host address to bind on (default: 127.0.0.1)
      --no-browser           Do not automatically open the browser
      --reuse-html [path]    Attach to an existing rendered HTML file instead of running Pass 1
      --quarto-bin <path>    Path to the quarto executable (default: quarto)
      --quarto-args <args>   Extra space-separated arguments passed to quarto render
  -v, --version              Show version
  -h, --help                 Show this help message
`);
}

export function parseCliArgs(argv: string[]): CliArgs {
  let docPath: string | null = null;
  let port = 0;
  let host = "127.0.0.1";
  let openBrowser = true;
  let reuseHtmlFlag = false;
  let reuseHtmlExplicit: string | undefined;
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
      continue;
    }
    if (arg === "--host") {
      const next = argv[++i];
      if (!next) throw new Error("Missing value for --host");
      host = next;
      continue;
    }
    if (arg === "--no-browser") {
      openBrowser = false;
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
    port,
    host,
    openBrowser,
    reuseHtmlPath,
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

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  const docDir = dirname(args.docPath);
  pruneStaleShadowFiles(docDir);

  let activeCleanupPaths: string[] = [];

  console.log(
    args.reuseHtmlPath
      ? `[prozen] Reusing rendered HTML: ${args.reuseHtmlPath}`
      : `[prozen] Running Pass-1 Quarto render on ${args.docPath}...`,
  );

  const pass1 = await runQuartoPass1({
    rootPath: args.docPath,
    luaFilterContent: LUA_FILTER_SOURCE,
    extraQuartoArgs: args.extraQuartoArgs,
    quartoBin: args.quartoBin,
    reuseHtmlPath: args.reuseHtmlPath,
    onLog: (line) => console.error(`[quarto] ${line}`),
  });
  activeCleanupPaths = pass1.cleanupPaths;

  const manifest = extractManifest(pass1.shadow, pass1.htmlContent, pass1.sidecar);
  console.log(
    `[prozen] Pass 1 complete in ${pass1.durationMs} ms ` +
      `(${pass1.shadow.watchedQmdFiles.length} .qmd, ${Object.keys(manifest.cells).length} cells, ` +
      `${Object.keys(manifest.inlines).length} inlines, ${Object.keys(manifest.xrefs).length} xrefs, ` +
      `${Object.keys(manifest.citations).length} citations)`,
  );

  const server = new ProzenServer({
    port: args.port,
    host: args.host,
    htmlContent: pass1.htmlContent,
    manifest,
    watchedFiles: pass1.shadow.watchedFiles,
    watchedQmdFiles: pass1.shadow.watchedQmdFiles,
    watchedBibFiles: pass1.shadow.watchedBibFiles,
    assets: getBundledAssets(),
    onLog: (msg) => console.error(`[prozen] ${msg}`),
    onResync: async () => {
      console.log("[prozen] Background Pass-1 re-sync started...");
      const next = await runQuartoPass1({
        rootPath: args.docPath,
        luaFilterContent: LUA_FILTER_SOURCE,
        extraQuartoArgs: args.extraQuartoArgs,
        quartoBin: args.quartoBin,
        onLog: (line) => console.error(`[quarto] ${line}`),
      });
      const prevCleanup = activeCleanupPaths;
      activeCleanupPaths = next.cleanupPaths;
      // Clean up superseded shadow HTML/_files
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
        watchedFiles: next.shadow.watchedFiles,
        watchedQmdFiles: next.shadow.watchedQmdFiles,
        watchedBibFiles: next.shadow.watchedBibFiles,
      };
    },
  });

  registerSession({
    port: server.port,
    pid: process.pid,
    rootFile: args.docPath,
    docDir: pass1.shadow.docDir,
    projectDir: pass1.shadow.projectDir,
    watchedFiles: pass1.shadow.watchedFiles,
    startedAt: new Date().toISOString(),
  });

  console.log(`[prozen] Live preview ready at ${server.url}`);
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

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[prozen] Fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
