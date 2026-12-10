#!/usr/bin/env bun
import { basename, dirname, extname, join, resolve } from "node:path";
import { getBundledAssets, LUA_FILTER_SOURCE } from "./assets.ts";
import { findModifiedQmdFilesSince } from "./cache.ts";
import { registerSession, unregisterSession } from "./lockfile.ts";
import { extractManifest } from "./manifest.ts";
import {
  type CacheLocation,
  cleanupPathsList,
  pruneStaleShadowFiles,
  runFullQuartoRender,
  runQuartoPass1,
  toPosixRel,
} from "./quarto.ts";
import { ProzenServer } from "./server.ts";

const VERSION = "0.1.0";
const DEFAULT_PORT = 4343;

interface CliArgs {
  docPath: string;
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
  browserEdit: boolean;
  quartoBin: string;
  extraQuartoArgs: string[];
}

function printHelp(): void {
  console.log(`prozen v${VERSION} — Fast keystroke-level live prose previewer for Quarto HTML

Usage:
  prozen <document.qmd> [options] [-- <quarto render args...>]

Options:
  -p, --port <port>          Port to bind on (default: ${DEFAULT_PORT}, falling back to a free port if busy)
      --host <host>          Host address to bind on (default: 127.0.0.1)
  -o, --open                 Automatically open a new browser tab on startup (default: off/silent)
      --no-browser           Do not open a browser tab (default)
      --render               Force a fresh Pass-1 shadow render on launch (bypassing persistent cache)
      --full-render          Run a real full quarto render (or --render-cmd) before launching
      --render-cmd <cmd>     Custom shell command for --full-render and the web UI Render button
      --cache-loc <loc>      Where to keep Pass-1 rendered _files/: tmp (default) or adjacent
      --no-cache             Disable persistent on-disk Pass-1 caching
      --reuse-html [path]    Attach to an existing rendered HTML file instead of running Pass 1
      --no-edit              Disable in-browser prose editing (read-only preview for external editors)
      --quarto-bin <path>    Path to the quarto executable (default: quarto)
      --quarto-args <args>   Extra space-separated arguments passed to quarto render
  -v, --version              Show version
  -h, --help                 Show this help message
`);
}

export function parseCliArgs(argv: string[]): CliArgs {
  let docPath: string | null = null;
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

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[prozen] Fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
