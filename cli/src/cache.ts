import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { type LuaFilterSidecar, shortHash } from "@prozen/shared";
import { canonicalPath } from "./lockfile.ts";

export interface Pass1CacheMeta {
  version: 1;
  rootAbsPath: string;
  renderedAt: string;
  renderedAtMs: number;
  filesDirName: string | null;
}

export interface LoadedPass1Cache {
  cacheDir: string;
  htmlContent: string;
  sidecar: LuaFilterSidecar | null;
  renderedAt: string;
  renderedAtMs: number;
}

export function getPass1CacheBaseDir(): string {
  if (process.env.PROZEN_CACHE_DIR) {
    return resolve(process.env.PROZEN_CACHE_DIR);
  }
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(cacheHome, "prozen", "pass1");
}

export function getPass1CacheDir(rootAbsPath: string): string {
  const key = shortHash(canonicalPath(rootAbsPath), 12);
  return join(getPass1CacheBaseDir(), key);
}

function moveDirSafe(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch {
    cpSync(src, dest, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
}

export function loadPass1Cache(rootAbsPath: string): LoadedPass1Cache | null {
  const cacheDir = getPass1CacheDir(rootAbsPath);
  const metaPath = join(cacheDir, "meta.json");
  const htmlPath = join(cacheDir, "pass1.html");
  if (!existsSync(metaPath) || !existsSync(htmlPath)) {
    return null;
  }

  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<Pass1CacheMeta>;
    if (meta.version !== 1 || typeof meta.renderedAt !== "string") {
      return null;
    }
    if (meta.filesDirName && !existsSync(join(cacheDir, meta.filesDirName))) {
      return null;
    }

    const htmlContent = readFileSync(htmlPath, "utf8");
    const sidecarPath = join(cacheDir, "sidecar.json");
    let sidecar: LuaFilterSidecar | null = null;
    if (existsSync(sidecarPath)) {
      try {
        sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as LuaFilterSidecar;
      } catch {
        sidecar = null;
      }
    }

    return {
      cacheDir,
      htmlContent,
      sidecar,
      renderedAt: meta.renderedAt,
      renderedAtMs: typeof meta.renderedAtMs === "number" ? meta.renderedAtMs : Date.parse(meta.renderedAt) || 0,
    };
  } catch {
    return null;
  }
}

export function savePass1Cache(
  rootAbsPath: string,
  data: {
    htmlContent: string;
    sidecar: LuaFilterSidecar | null;
    shadowFilesDir: string | null;
  },
): { cacheDir: string; renderedAt: string; renderedAtMs: number } {
  const cacheDir = getPass1CacheDir(rootAbsPath);
  mkdirSync(cacheDir, { recursive: true });

  // Prune any previous `_files` folders inside this document's cache dir
  try {
    for (const entry of readdirSync(cacheDir)) {
      if (entry.endsWith("_files")) {
        rmSync(join(cacheDir, entry), { recursive: true, force: true });
      }
    }
  } catch {
    // Best-effort
  }

  let filesDirName: string | null = null;
  if (data.shadowFilesDir && existsSync(data.shadowFilesDir)) {
    filesDirName = basename(data.shadowFilesDir);
    moveDirSafe(data.shadowFilesDir, join(cacheDir, filesDirName));
  }

  writeFileSync(join(cacheDir, "pass1.html"), data.htmlContent, "utf8");
  const sidecarPath = join(cacheDir, "sidecar.json");
  if (data.sidecar) {
    writeFileSync(sidecarPath, JSON.stringify(data.sidecar), "utf8");
  } else if (existsSync(sidecarPath)) {
    rmSync(sidecarPath, { force: true });
  }

  const now = new Date();
  const renderedAt = now.toISOString();
  const renderedAtMs = now.getTime();
  const meta: Pass1CacheMeta = {
    version: 1,
    rootAbsPath: canonicalPath(rootAbsPath),
    renderedAt,
    renderedAtMs,
    filesDirName,
  };
  const metaPath = join(cacheDir, "meta.json");
  const tmpMeta = `${metaPath}.${process.pid}.tmp`;
  writeFileSync(tmpMeta, JSON.stringify(meta, null, 2), "utf8");
  renameSync(tmpMeta, metaPath);

  return { cacheDir, renderedAt, renderedAtMs };
}

/**
 * Return watched `.qmd` files modified on disk after `sinceMs` so launching from
 * a cached Pass-1 automatically patches any offline prose edits on browser connect.
 */
export function findModifiedQmdFilesSince(
  watchedQmdFiles: string[],
  sinceMs: number,
): Array<{ absPath: string; content: string }> {
  if (sinceMs <= 0) return [];
  const modified: Array<{ absPath: string; content: string }> = [];
  for (const absPath of watchedQmdFiles) {
    try {
      const st = statSync(absPath);
      if (st.mtimeMs > sinceMs + 500) {
        modified.push({ absPath, content: readFileSync(absPath, "utf8") });
      }
    } catch {
      // Skip unreadable file
    }
  }
  return modified;
}
