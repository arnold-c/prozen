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
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { type LuaFilterSidecar, type QuartoProjectType, shortHash } from "@prozen/shared";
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

export interface ProjectPass1CacheMeta {
  version: 1;
  kind: "project";
  projectDir: string;
  projectType: QuartoProjectType;
  outputDirRel: string;
  renderedAt: string;
  renderedAtMs: number;
  pageOrder: string[];
  pageRenderedAtMs: Record<string, number>;
}

export interface LoadedProjectPass1Cache {
  cacheDir: string;
  siteDir: string;
  pagesHtml: Record<string, string>;
  sidecars: Record<string, LuaFilterSidecar | null>;
  renderedAt: string;
  renderedAtMs: number;
  pageRenderedAtMs: Record<string, number>;
}

function safeRouteKey(route: string): string {
  return route.replace(/\\/g, "/").replace(/^\/+/, "").replace(/[/:\\]/g, "__");
}

export function getProjectPass1CacheDir(projectDir: string): string {
  const key = shortHash(canonicalPath(projectDir), 12);
  return join(getPass1CacheBaseDir(), `project-${key}`);
}

export function loadProjectPass1Cache(
  projectDir: string,
  expectedRoutes?: string[],
): LoadedProjectPass1Cache | null {
  const cacheDir = getProjectPass1CacheDir(projectDir);
  const metaPath = join(cacheDir, "meta.json");
  const siteDir = join(cacheDir, "site");
  if (!existsSync(metaPath) || !existsSync(siteDir)) {
    return null;
  }

  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<ProjectPass1CacheMeta>;
    if (meta.version !== 1 || meta.kind !== "project" || !Array.isArray(meta.pageOrder)) {
      return null;
    }

    const routesToLoad = expectedRoutes && expectedRoutes.length > 0 ? expectedRoutes : meta.pageOrder;
    const pagesHtml: Record<string, string> = {};
    const sidecars: Record<string, LuaFilterSidecar | null> = {};
    const sidecarsDir = join(cacheDir, "sidecars");

    for (const route of routesToLoad) {
      const htmlPath = join(siteDir, route);
      if (!existsSync(htmlPath)) {
        // Missing expected page means cache is stale/incomplete
        return null;
      }
      pagesHtml[route] = readFileSync(htmlPath, "utf8");

      const scPath = join(sidecarsDir, `${safeRouteKey(route)}.json`);
      if (existsSync(scPath)) {
        try {
          sidecars[route] = JSON.parse(readFileSync(scPath, "utf8")) as LuaFilterSidecar;
        } catch {
          sidecars[route] = null;
        }
      } else {
        sidecars[route] = null;
      }
    }

    const renderedAt = typeof meta.renderedAt === "string" ? meta.renderedAt : new Date(0).toISOString();
    const renderedAtMs =
      typeof meta.renderedAtMs === "number" ? meta.renderedAtMs : Date.parse(renderedAt) || 0;
    const pageRenderedAtMs: Record<string, number> = {};
    for (const route of routesToLoad) {
      const ts = meta.pageRenderedAtMs?.[route];
      pageRenderedAtMs[route] = typeof ts === "number" ? ts : renderedAtMs;
    }

    return {
      cacheDir,
      siteDir,
      pagesHtml,
      sidecars,
      renderedAt,
      renderedAtMs,
      pageRenderedAtMs,
    };
  } catch {
    return null;
  }
}

export function saveProjectPass1Cache(
  projectDir: string,
  data: {
    projectType: QuartoProjectType;
    outputDirRel: string;
    siteSrcDir: string;
    pageOrder: string[];
    sidecars: Record<string, LuaFilterSidecar | null>;
    moveSiteDir?: boolean;
  },
): { cacheDir: string; siteDir: string; renderedAt: string; renderedAtMs: number } {
  const cacheDir = getProjectPass1CacheDir(projectDir);
  mkdirSync(cacheDir, { recursive: true });

  const siteDir = join(cacheDir, "site");
  if (resolve(data.siteSrcDir) !== resolve(siteDir)) {
    if (existsSync(siteDir)) {
      rmSync(siteDir, { recursive: true, force: true });
    }
    if (data.moveSiteDir) {
      moveDirSafe(data.siteSrcDir, siteDir);
    } else {
      cpSync(data.siteSrcDir, siteDir, { recursive: true });
    }
  }

  const sidecarsDir = join(cacheDir, "sidecars");
  rmSync(sidecarsDir, { recursive: true, force: true });
  mkdirSync(sidecarsDir, { recursive: true });
  for (const route of data.pageOrder) {
    const sc = data.sidecars[route];
    if (sc) {
      writeFileSync(join(sidecarsDir, `${safeRouteKey(route)}.json`), JSON.stringify(sc), "utf8");
    }
  }

  const now = new Date();
  const renderedAt = now.toISOString();
  const renderedAtMs = now.getTime();
  const pageRenderedAtMs: Record<string, number> = {};
  for (const route of data.pageOrder) {
    pageRenderedAtMs[route] = renderedAtMs;
  }

  const meta: ProjectPass1CacheMeta = {
    version: 1,
    kind: "project",
    projectDir: canonicalPath(projectDir),
    projectType: data.projectType,
    outputDirRel: data.outputDirRel,
    renderedAt,
    renderedAtMs,
    pageOrder: [...data.pageOrder],
    pageRenderedAtMs,
  };
  const metaPath = join(cacheDir, "meta.json");
  const tmpMeta = `${metaPath}.${process.pid}.tmp`;
  writeFileSync(tmpMeta, JSON.stringify(meta, null, 2), "utf8");
  renameSync(tmpMeta, metaPath);

  return { cacheDir, siteDir, renderedAt, renderedAtMs };
}

export function updateProjectPageInCache(
  projectDir: string,
  data: {
    route: string;
    htmlContent: string;
    sidecar: LuaFilterSidecar | null;
    extraAssetSrcDir?: string | null;
    extraAssetRelDir?: string | null;
  },
): { siteDir: string; renderedAtMs: number } | null {
  const cacheDir = getProjectPass1CacheDir(projectDir);
  const metaPath = join(cacheDir, "meta.json");
  const siteDir = join(cacheDir, "site");
  if (!existsSync(metaPath) || !existsSync(siteDir)) {
    return null;
  }

  try {
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as ProjectPass1CacheMeta;
    const htmlDest = join(siteDir, data.route);
    mkdirSync(dirname(htmlDest), { recursive: true });
    writeFileSync(htmlDest, data.htmlContent, "utf8");

    if (data.extraAssetSrcDir && data.extraAssetRelDir && existsSync(data.extraAssetSrcDir)) {
      const destAssets = join(siteDir, data.extraAssetRelDir);
      rmSync(destAssets, { recursive: true, force: true });
      mkdirSync(dirname(destAssets), { recursive: true });
      cpSync(data.extraAssetSrcDir, destAssets, { recursive: true });
    }

    const sidecarsDir = join(cacheDir, "sidecars");
    mkdirSync(sidecarsDir, { recursive: true });
    const scPath = join(sidecarsDir, `${safeRouteKey(data.route)}.json`);
    if (data.sidecar) {
      writeFileSync(scPath, JSON.stringify(data.sidecar), "utf8");
    } else if (existsSync(scPath)) {
      rmSync(scPath, { force: true });
    }

    const renderedAtMs = Date.now();
    meta.pageRenderedAtMs = {
      ...(meta.pageRenderedAtMs ?? {}),
      [data.route]: renderedAtMs,
    };
    if (!meta.pageOrder.includes(data.route)) {
      meta.pageOrder.push(data.route);
    }

    const tmpMeta = `${metaPath}.${process.pid}.tmp`;
    writeFileSync(tmpMeta, JSON.stringify(meta, null, 2), "utf8");
    renameSync(tmpMeta, metaPath);

    return { siteDir, renderedAtMs };
  } catch {
    return null;
  }
}
