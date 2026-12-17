import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import YAML from "yaml";
import {
  type CellInfo,
  type LuaFilterSidecar,
  type PageRouteInfo,
  type QuartoProjectType,
  type RegionInfo,
  MARKERS,
  computeCellHash,
  isCellHidden,
  isFenceClose,
  makeCellId,
  makeIncludeSlotId,
  makeRegionId,
  normalizeLineEndings,
  normalizePageRoute,
  parseExecutableFenceLang,
  parseFenceOpen,
  parseIncludeDirective,
  scanInlineExecutions,
  splitByIncludes,
} from "@prozen/shared";
import {
  loadPass1Cache,
  loadProjectPass1Cache,
  savePass1Cache,
  saveProjectPass1Cache,
  updateProjectPageInCache,
} from "./cache.ts";

export interface ShadowBuildResult {
  shadowContent: string;
  rootAbsPath: string;
  rootRelFile: string;
  docDir: string;
  projectDir: string;
  /** Outermost repository/project root (e.g. git root) allowed for `../../` asset serving */
  serveRoot: string;
  /** Primary HTML-compatible format key from root YAML (e.g., "report-theme-html" or "html") */
  targetFormat: string;
  /** Absolute paths of all watched files (.qmd, .bib, .css, .scss) */
  watchedFiles: string[];
  watchedQmdFiles: string[];
  watchedBibFiles: string[];
  watchedCssFiles: string[];
  /** Relative POSIX path (from docDir) -> ordered regions */
  regions: Record<string, RegionInfo[]>;
  /** True when document uses knitr (enables bare `` `r expr` `` inline R syntax) */
  knitrInlineR: boolean;
  /** Keyed by `${relFile}::${cellId}` and also accessible per file */
  cells: Record<string, CellInfo>;
  /** inlineId -> original expression */
  inlineSources: Record<string, string>;
}

export type CacheLocation = "tmp" | "adjacent";

export interface QuartoPass1Result {
  shadow: ShadowBuildResult;
  htmlPath: string;
  htmlContent: string;
  sidecar: LuaFilterSidecar | null;
  /** Directory holding relocated `prozen-shadow-*_files/` when cacheLoc === "tmp" */
  cacheDir: string | null;
  /** True when loaded from the persistent on-disk Pass-1 cache */
  fromCache: boolean;
  /** Timestamp (ms) of when this Pass-1 HTML was rendered */
  renderedAtMs: number;
  cleanupPaths: string[];
  durationMs: number;
}

export function toPosixRel(fromDir: string, absPath: string): string {
  return relative(fromDir, absPath).replace(/\\/g, "/");
}

/**
 * Walk upward from docDir to find a Quarto project root (`_quarto.yml`/`_quarto.yaml`),
 * falling back to `.git`, or `docDir` itself.
 */
export function findProjectDir(docDir: string): string {
  let cur = resolve(docDir);
  let extFallback: string | null = null;
  let gitFallback: string | null = null;

  while (true) {
    if (existsSync(join(cur, "_quarto.yml")) || existsSync(join(cur, "_quarto.yaml"))) {
      return cur;
    }
    if (!extFallback && existsSync(join(cur, "_extensions"))) {
      extFallback = cur;
    }
    if (!gitFallback && existsSync(join(cur, ".git"))) {
      gitFallback = cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return extFallback ?? gitFallback ?? resolve(docDir);
}

/**
 * Walk upward from `startDir` to find the enclosing git repository root so
 * relative assets outside `docs/` (such as `../../pipelines/.../plot.png`)
 * can be served safely. Falls back to `projectDir`.
 */
export function findServeRoot(startDir: string, projectDir: string): string {
  let cur = resolve(startDir);
  while (true) {
    if (existsSync(join(cur, ".git"))) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return resolve(projectDir);
}

function asStringArray(value: unknown): string[] {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((s) => s.trim());
  }
  return [];
}

function extractYamlResourcePaths(yamlText: string): {
  bibs: string[];
  css: string[];
  htmlFormat: string | null;
  engine: string | null;
  hasJupyter: boolean;
} {
  const bibs: string[] = [];
  const css: string[] = [];
  let htmlFormat: string | null = null;
  let engine: string | null = null;
  let hasJupyter = false;
  if (!yamlText.trim()) return { bibs, css, htmlFormat, engine, hasJupyter };

  try {
    const parsed = YAML.parse(yamlText) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return { bibs, css, htmlFormat, engine, hasJupyter };

    if (typeof parsed.engine === "string" && parsed.engine.trim()) {
      engine = parsed.engine.trim().toLowerCase();
    }
    if (parsed.jupyter !== undefined && parsed.jupyter !== null && parsed.jupyter !== false) {
      hasJupyter = true;
    }

    bibs.push(...asStringArray(parsed.bibliography));
    css.push(...asStringArray(parsed.css));

    const format = parsed.format;
    if (typeof format === "string") {
      if (format === "html" || format.endsWith("-html") || format === "revealjs") {
        htmlFormat = format;
      }
    } else if (format && typeof format === "object") {
      for (const [fmtKey, fmtVal] of Object.entries(format as Record<string, unknown>)) {
        if (
          !htmlFormat &&
          (fmtKey === "html" || fmtKey.endsWith("-html") || fmtKey === "revealjs" || fmtKey.endsWith("-revealjs"))
        ) {
          htmlFormat = fmtKey;
        }
        if (fmtVal && typeof fmtVal === "object") {
          const rec = fmtVal as Record<string, unknown>;
          bibs.push(...asStringArray(rec.bibliography));
          css.push(...asStringArray(rec.css));
          for (const theme of asStringArray(rec.theme)) {
            if (theme.endsWith(".scss") || theme.endsWith(".css")) {
              css.push(theme);
            }
          }
        }
      }
    }
  } catch {
    // Malformed YAML frontmatter shouldn't crash discovery; Quarto itself will report syntax errors.
  }

  return { bibs, css, htmlFormat, engine, hasJupyter };
}

function escapeCommentAttr(val: string): string {
  return val.replace(/["<>]/g, "").replace(/--/g, "-");
}

function makeRawHtmlBlock(comment: string): string {
  return `\n\`\`\`{=html}\n<!-- ${comment} -->\n\`\`\`\n`;
}

/**
 * Instrument inline executable expressions inside non-fenced prose text.
 */
function instrumentInlineProse(
  proseText: string,
  inlineSources: Record<string, string>,
  allowBareR = false,
): string {
  const matches = scanInlineExecutions(proseText, { allowBareR });
  if (matches.length === 0) return proseText;

  let out = proseText;
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i]!;
    inlineSources[m.inlineId] = m.expr;
    const replacement = `[${m.raw}]{.${MARKERS.inlineClass} ${MARKERS.inlineHashAttr}="${m.inlineId}"}`;
    out = out.slice(0, m.start) + replacement + out.slice(m.end);
  }
  return out;
}

/**
 * Instrument a single prose chunk (which may contain fenced code blocks and inline code).
 * Occurrence indices for duplicate cells are tracked per file via `cellOccurrences`.
 */
export function instrumentProseChunk(
  chunkContent: string,
  relFile: string,
  cellOccurrences: Map<string, number>,
  cellsOut: Record<string, CellInfo>,
  inlineSources: Record<string, string>,
  expandEmbeddedInclude?: (targetPath: string, line: number) => string,
  allowBareInlineR = false,
): string {
  const lines = normalizeLineEndings(chunkContent).split("\n");
  const outParts: string[] = [];
  let proseBuf: string[] = [];

  const flushProse = () => {
    if (proseBuf.length === 0) return;
    outParts.push(instrumentInlineProse(proseBuf.join("\n"), inlineSources, allowBareInlineR));
    proseBuf = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = parseFenceOpen(line);

    if (fence) {
      flushProse();
      const blockLines: string[] = [line];
      const bodyLines: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        const l = lines[j]!;
        blockLines.push(l);
        if (isFenceClose(l, fence.fenceChar, fence.fenceLen)) {
          closed = true;
          break;
        }
        bodyLines.push(l);
        j++;
      }

      const execLang = parseExecutableFenceLang(fence.info);
      const rawBlock = blockLines.join("\n");

      if (execLang) {
        const body = bodyLines.join("\n");
        const hidden = isCellHidden(fence.info, body);
        const hash = computeCellHash(fence.info, body);
        const occ = cellOccurrences.get(hash) ?? 0;
        cellOccurrences.set(hash, occ + 1);
        const cellId = makeCellId(hash, occ);

        if (!hidden) {
          cellsOut[`${relFile}::${cellId}`] = {
            id: cellId,
            file: relFile,
            hash,
            occurrence: occ,
            lang: execLang,
          };
          outParts.push(
            makeRawHtmlBlock(`${MARKERS.cellStartPrefix} id="${cellId}"`) +
              rawBlock +
              makeRawHtmlBlock(`${MARKERS.cellEndPrefix} id="${cellId}"`),
          );
        } else {
          outParts.push(rawBlock);
        }
      } else {
        outParts.push(rawBlock);
      }

      i = closed ? j + 1 : lines.length;
      continue;
    }

    // Handle `{{< include ... >}}` nested inside an open fenced div (`::: {#fig-...}`)
    // by expanding it inside a preserved cell slot so the outer region stays balanced.
    if (expandEmbeddedInclude) {
      const incTarget = parseIncludeDirective(line);
      if (incTarget !== null) {
        flushProse();
        const slotId = makeIncludeSlotId(incTarget);
        const expanded = expandEmbeddedInclude(incTarget, i + 1);
        outParts.push(
          makeRawHtmlBlock(`${MARKERS.cellStartPrefix} id="${slotId}"`) +
            expanded +
            makeRawHtmlBlock(`${MARKERS.cellEndPrefix} id="${slotId}"`),
        );
        i++;
        continue;
      }
    }

    proseBuf.push(line);
    i++;
  }

  flushProse();
  return outParts.join("\n");
}

export interface BuildShadowOptions {
  /**
   * Directory used as the base for relative POSIX keys (`rootRelFile`, `regions`, `cells`,
   * and `prozen:region-start file="..."` comments). Defaults to `dirname(rootPath)` for
   * single documents, and is set to `projectDir` for multi-page website/book projects.
   */
  keyRootDir?: string;
}

export interface QuartoProjectInfo {
  projectDir: string;
  configPath: string | null;
  projectType: QuartoProjectType;
  outputDir: string;
  outputDirRel: string;
  /** Ordered absolute paths to renderable `.qmd` page entrypoints */
  inputFiles: string[];
  title?: string;
  bibFiles: string[];
  cssFiles: string[];
  targetFormat: string;
  inspectedViaQuarto: boolean;
}

export interface PageShadowEntry {
  route: string;
  sourceFile: string;
  absPath: string;
  title?: string;
  shadow: ShadowBuildResult;
}

export interface ProjectShadowBuildResult {
  project: QuartoProjectInfo;
  serveRoot: string;
  /** Route (e.g. "index.html", "chapters/01-intro.html") -> page shadow entry */
  pages: Record<string, PageShadowEntry>;
  /** Ordered list of page routes */
  pageOrder: string[];
  /** Default landing route (prefers "index.html" if present) */
  defaultRoute: string;
  /** Ordered project-wide route index */
  pageRoutes: PageRouteInfo[];
  /** Project-relative `.qmd` file -> route(s) that render it */
  fileToRoutes: Record<string, string[]>;
  /** Deduplicated absolute paths across all pages */
  watchedFiles: string[];
  watchedQmdFiles: string[];
  watchedBibFiles: string[];
  watchedCssFiles: string[];
}

export function isMultiPageProjectType(type: QuartoProjectType): boolean {
  return type === "website" || type === "book";
}

export function computePageRoute(projectDir: string, pageAbsPath: string): string {
  const rel = toPosixRel(projectDir, pageAbsPath);
  const ext = extname(rel);
  const withoutExt = ext ? rel.slice(0, -ext.length) : rel;
  return normalizePageRoute(`${withoutExt}.html`);
}

function normalizeProjectType(raw: unknown): QuartoProjectType {
  if (typeof raw !== "string") return "default";
  const norm = raw.trim().toLowerCase();
  if (norm === "website" || norm === "book" || norm === "manuscript") return norm;
  return "default";
}

function extractBookEntryPaths(entries: unknown): string[] {
  const out: string[] = [];
  if (!Array.isArray(entries)) return out;
  for (const item of entries) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (typeof rec.part === "string" && rec.part.trim() && rec.part.trim().endsWith(".qmd")) {
        out.push(rec.part.trim());
      }
      if (typeof rec.href === "string" && rec.href.trim() && rec.href.trim().endsWith(".qmd")) {
        out.push(rec.href.trim());
      }
      if (Array.isArray(rec.chapters)) {
        out.push(...extractBookEntryPaths(rec.chapters));
      }
    }
  }
  return out;
}

const IGNORED_PROJECT_DIRS = new Set([
  ".git",
  ".jj",
  ".quarto",
  "node_modules",
  "_site",
  "_book",
  "_freeze",
  "_extensions",
  "site_libs",
  ".venv",
  "venv",
  "renv",
  "packrat",
]);

function discoverProjectQmdFiles(projectDir: string, outputDirRel: string): string[] {
  const outDirAbs = resolve(projectDir, outputDirRel);
  const results: string[] = [];

  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (
        name.startsWith(".") ||
        name.startsWith("_") ||
        name.startsWith("prozen-shadow-") ||
        IGNORED_PROJECT_DIRS.has(name) ||
        name.endsWith("_files")
      ) {
        continue;
      }
      const abs = join(dir, name);
      if (abs === outDirAbs) continue;
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(abs);
      } else if (st.isFile() && extname(name).toLowerCase() === ".qmd") {
        results.push(abs);
      }
    }
  };

  walk(projectDir);
  // Put index.qmd first if present
  const indexAbs = resolve(projectDir, "index.qmd");
  results.sort((a, b) => {
    if (a === indexAbs) return -1;
    if (b === indexAbs) return 1;
    return a.localeCompare(b);
  });
  return results;
}

function findQuartoConfigDir(targetPath: string): { projectDir: string; configPath: string } | null {
  const abs = resolve(targetPath);
  let cur = abs;
  try {
    if (existsSync(abs) && statSync(abs).isFile()) {
      cur = dirname(abs);
    }
  } catch {
    cur = dirname(abs);
  }

  while (true) {
    for (const cfgName of ["_quarto.yml", "_quarto.yaml"]) {
      const cfgPath = join(cur, cfgName);
      if (existsSync(cfgPath)) {
        return { projectDir: cur, configPath: cfgPath };
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Inspect a Quarto project (`_quarto.yml` / `_quarto.yaml`) via `quarto inspect` when
 * available, with a complete static YAML + directory discovery fallback.
 */
export function inspectQuartoProject(
  targetPath: string,
  options?: { quartoBin?: string; skipQuartoCli?: boolean },
): QuartoProjectInfo | null {
  const found = findQuartoConfigDir(targetPath);
  if (!found) return null;

  const { projectDir, configPath } = found;
  const rawYaml = readFileSync(configPath, "utf8");
  let parsed: Record<string, unknown> = {};
  try {
    const doc = YAML.parse(rawYaml);
    if (doc && typeof doc === "object") {
      parsed = doc as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }

  let inspectedViaQuarto = false;
  let inspectedConfig: Record<string, unknown> | null = null;
  let inspectedInputFiles: string[] | null = null;

  if (!options?.skipQuartoCli) {
    const quartoBin = options?.quartoBin ?? "quarto";
    try {
      const proc = Bun.spawnSync([quartoBin, "inspect", projectDir], {
        cwd: projectDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode === 0) {
        const text = new TextDecoder().decode(proc.stdout);
        const json = JSON.parse(text) as {
          config?: Record<string, unknown>;
          files?: { input?: unknown };
        };
        if (json && typeof json === "object") {
          inspectedViaQuarto = true;
          if (json.config && typeof json.config === "object") {
            inspectedConfig = json.config;
          }
          if (Array.isArray(json.files?.input)) {
            inspectedInputFiles = json.files.input
              .filter((p): p is string => typeof p === "string" && p.toLowerCase().endsWith(".qmd"))
              .map((p) => resolve(projectDir, p))
              .filter((abs) => existsSync(abs));
          }
        }
      }
    } catch {
      // Quarto CLI unavailable — fall back to static YAML inspection
    }
  }

  const effectiveCfg = inspectedConfig ?? parsed;
  const projectRec =
    effectiveCfg.project && typeof effectiveCfg.project === "object"
      ? (effectiveCfg.project as Record<string, unknown>)
      : {};
  const bookRec =
    effectiveCfg.book && typeof effectiveCfg.book === "object"
      ? (effectiveCfg.book as Record<string, unknown>)
      : {};
  const websiteRec =
    effectiveCfg.website && typeof effectiveCfg.website === "object"
      ? (effectiveCfg.website as Record<string, unknown>)
      : {};

  const projectType = normalizeProjectType(projectRec.type);
  const defaultOutDir =
    projectType === "book" ? "_book" : projectType === "website" ? "_site" : "_site";
  const outputDirRel =
    typeof projectRec["output-dir"] === "string" && projectRec["output-dir"].trim()
      ? projectRec["output-dir"].trim().replace(/\\/g, "/").replace(/\/+$/, "")
      : defaultOutDir;
  const outputDir = resolve(projectDir, outputDirRel);

  const title =
    typeof bookRec.title === "string" && bookRec.title.trim()
      ? bookRec.title.trim()
      : typeof websiteRec.title === "string" && websiteRec.title.trim()
        ? websiteRec.title.trim()
        : typeof projectRec.title === "string" && projectRec.title.trim()
          ? projectRec.title.trim()
          : undefined;

  const { bibs, css, htmlFormat } = extractYamlResourcePaths(rawYaml);
  const bibFiles = bibs
    .map((b) => resolve(projectDir, b))
    .filter((abs) => existsSync(abs));
  const cssFiles = css
    .map((c) => resolve(projectDir, c))
    .filter((abs) => existsSync(abs));

  let inputFiles: string[];
  if (inspectedInputFiles && inspectedInputFiles.length > 0) {
    inputFiles = Array.from(new Set(inspectedInputFiles));
  } else if (projectType === "book") {
    const bookRelPaths = [
      ...extractBookEntryPaths(bookRec.chapters),
      ...extractBookEntryPaths(bookRec.appendices),
    ];
    const resolvedBookFiles = bookRelPaths
      .map((p) => resolve(projectDir, p))
      .filter((abs) => existsSync(abs) && extname(abs).toLowerCase() === ".qmd");
    inputFiles =
      resolvedBookFiles.length > 0
        ? Array.from(new Set(resolvedBookFiles))
        : discoverProjectQmdFiles(projectDir, outputDirRel);
  } else {
    // Check explicit project.render list if specified without globs
    const renderTargets = asStringArray(projectRec.render);
    const explicitFiles = renderTargets
      .filter((t) => !t.startsWith("!") && !t.includes("*") && t.toLowerCase().endsWith(".qmd"))
      .map((t) => resolve(projectDir, t))
      .filter((abs) => existsSync(abs));
    inputFiles =
      explicitFiles.length > 0 && explicitFiles.length === renderTargets.length
        ? Array.from(new Set(explicitFiles))
        : discoverProjectQmdFiles(projectDir, outputDirRel);
  }

  return {
    projectDir,
    configPath,
    projectType,
    outputDir,
    outputDirRel,
    inputFiles,
    title,
    bibFiles,
    cssFiles,
    targetFormat: htmlFormat ?? "html",
    inspectedViaQuarto,
  };
}

/**
 * Recursively expand `{{< include >}}` directives starting from `rootPath` and
 * produce an instrumented shadow `.qmd` document plus watch/region/cell metadata.
 */
export function buildShadowDocument(
  rootPath: string,
  options?: BuildShadowOptions,
): ShadowBuildResult {
  const rootAbsPath = resolve(rootPath);
  if (!existsSync(rootAbsPath)) {
    throw new Error(`Quarto document not found: ${rootAbsPath}`);
  }

  const docDir = dirname(rootAbsPath);
  const projectDir = findProjectDir(docDir);
  const keyRootDir = options?.keyRootDir ? resolve(options.keyRootDir) : docDir;
  const serveRoot = findServeRoot(docDir, projectDir);
  const rootRelFile = toPosixRel(keyRootDir, rootAbsPath);

  const watchedQmdSet = new Set<string>();
  const watchedBibSet = new Set<string>();
  const watchedCssSet = new Set<string>();
  const regions: Record<string, RegionInfo[]> = {};
  const cells: Record<string, CellInfo> = {};
  const inlineSources: Record<string, string> = {};

  // Check project-level _quarto.yml for bibliography / css / engine
  let projectEngine: string | null = null;
  let projectHasJupyter = false;
  for (const cfgName of ["_quarto.yml", "_quarto.yaml"]) {
    const cfgPath = join(projectDir, cfgName);
    if (existsSync(cfgPath)) {
      const { bibs, css, engine, hasJupyter } = extractYamlResourcePaths(readFileSync(cfgPath, "utf8"));
      if (engine && !projectEngine) projectEngine = engine;
      if (hasJupyter) projectHasJupyter = true;
      for (const b of bibs) {
        const abs = resolve(projectDir, b);
        if (existsSync(abs)) watchedBibSet.add(abs);
      }
      for (const c of css) {
        const abs = resolve(projectDir, c);
        if (existsSync(abs)) watchedCssSet.add(abs);
      }
    }
  }

  let rootFrontmatterRaw: string | null = null;
  let targetFormat = "html";
  const activeStack = new Set<string>();
  const fileTextCache = new Map<string, string>();

  function readCachedQmd(canonical: string): string {
    const hit = fileTextCache.get(canonical);
    if (hit !== undefined) return hit;
    const content = normalizeLineEndings(readFileSync(canonical, "utf8"));
    fileTextCache.set(canonical, content);
    return content;
  }

  function resolveIncludeTarget(currentFile: string, targetPath: string): string {
    // 1. Project-root relative path (leading `/`), e.g. `{{< include /_includes/foo.qmd >}}`
    if (targetPath.startsWith("/")) {
      const stripped = targetPath.replace(/^\/+/, "");
      const fromProject = resolve(projectDir, stripped);
      if (existsSync(fromProject)) return fromProject;
      const fromDoc = resolve(docDir, stripped);
      if (existsSync(fromDoc)) return fromDoc;
      return fromProject;
    }

    // 2. Quarto pastes included content into the root document, so nested relative
    //    `{{< include >}}` paths resolve relative to `docDir` first.
    const fromDoc = resolve(docDir, targetPath);
    if (existsSync(fromDoc)) return fromDoc;

    // 3. Fallback: relative to the directly including file's directory
    const fromCurrent = resolve(dirname(currentFile), targetPath);
    if (existsSync(fromCurrent)) return fromCurrent;

    // 4. Fallback: relative to project root
    const fromProject = resolve(projectDir, targetPath);
    if (existsSync(fromProject)) return fromProject;

    return fromDoc;
  }

  function detectKnitrInlineR(): boolean {
    const rootRaw = readCachedQmd(rootAbsPath);
    const { frontmatter: rootFm } = splitByIncludes(rootRaw, true);
    const rootYaml = rootFm ? extractYamlResourcePaths(rootFm.yaml) : null;
    const effectiveEngine = rootYaml?.engine ?? projectEngine;
    if (effectiveEngine === "knitr") return true;
    if (effectiveEngine !== null) return false;
    if (rootYaml?.hasJupyter || projectHasJupyter) return false;

    const visited = new Set<string>();
    const hasRCellInTree = (absPath: string): boolean => {
      const canonical = resolve(absPath);
      if (visited.has(canonical) || !existsSync(canonical)) return false;
      visited.add(canonical);

      const raw = readCachedQmd(canonical);
      const { chunks } = splitByIncludes(raw, true);
      for (const chunk of chunks) {
        if (chunk.type === "include") {
          const targetAbs = resolveIncludeTarget(canonical, chunk.targetPath);
          if (hasRCellInTree(targetAbs)) return true;
        } else {
          const lines = chunk.content.split("\n");
          let activeFence: { fenceChar: "`" | "~"; fenceLen: number } | null = null;
          for (const line of lines) {
            if (activeFence) {
              if (isFenceClose(line, activeFence.fenceChar, activeFence.fenceLen)) {
                activeFence = null;
              }
              continue;
            }
            const fence = parseFenceOpen(line);
            if (fence) {
              const lang = parseExecutableFenceLang(fence.info);
              if (lang && lang.toLowerCase() === "r") {
                return true;
              }
              activeFence = { fenceChar: fence.fenceChar, fenceLen: fence.fenceLen };
              continue;
            }
            const embeddedInc = parseIncludeDirective(line);
            if (embeddedInc) {
              const targetAbs = resolveIncludeTarget(canonical, embeddedInc);
              if (hasRCellInTree(targetAbs)) return true;
            }
          }
        }
      }
      return false;
    };

    return hasRCellInTree(rootAbsPath);
  }

  const knitrInlineR = detectKnitrInlineR();

  function expandFile(
    absPath: string,
    isRoot: boolean,
    includedFrom?: { file: string; line: number },
    wrapRegions = true,
  ): string {
    const canonical = resolve(absPath);
    if (activeStack.has(canonical)) {
      throw new Error(`Circular {{< include >}} detected involving: ${canonical}`);
    }
    if (!existsSync(canonical)) {
      const origin = includedFrom ? ` (included from ${includedFrom.file}:${includedFrom.line})` : "";
      throw new Error(`Included file not found: ${canonical}${origin}`);
    }

    activeStack.add(canonical);
    watchedQmdSet.add(canonical);

    const raw = readCachedQmd(canonical);
    const relFile = toPosixRel(keyRootDir, canonical);
    const { frontmatter, chunks } = splitByIncludes(raw, true);

    if (frontmatter) {
      const { bibs, css, htmlFormat } = extractYamlResourcePaths(frontmatter.yaml);
      if (isRoot) {
        rootFrontmatterRaw = `---\n${frontmatter.yaml}\n---\n`;
        if (htmlFormat) {
          targetFormat = htmlFormat;
        }
      }
      const baseDir = dirname(canonical);
      for (const b of bibs) {
        const resolvedBib = b.startsWith("/")
          ? resolve(projectDir, b.replace(/^\/+/, ""))
          : existsSync(resolve(docDir, b))
            ? resolve(docDir, b)
            : resolve(baseDir, b);
        if (existsSync(resolvedBib)) watchedBibSet.add(resolvedBib);
      }
      for (const c of css) {
        const resolvedCss = c.startsWith("/")
          ? resolve(projectDir, c.replace(/^\/+/, ""))
          : existsSync(resolve(docDir, c))
            ? resolve(docDir, c)
            : resolve(baseDir, c);
        if (existsSync(resolvedCss)) watchedCssSet.add(resolvedCss);
      }
    }

    const fileRegions = wrapRegions ? (regions[relFile] ??= []) : [];
    const cellOccurrences = new Map<string, number>();
    const pieces: string[] = [];

    for (const chunk of chunks) {
      if (chunk.type === "include") {
        const targetAbs = resolveIncludeTarget(canonical, chunk.targetPath);
        pieces.push(expandFile(targetAbs, false, { file: relFile, line: chunk.line }, wrapRegions));
      } else {
        const instrumented = instrumentProseChunk(
          chunk.content,
          relFile,
          cellOccurrences,
          cells,
          inlineSources,
          (embeddedTarget, lineOffset) => {
            const targetAbs = resolveIncludeTarget(canonical, embeddedTarget);
            return expandFile(
              targetAbs,
              false,
              { file: relFile, line: chunk.startLine + lineOffset - 1 },
              false,
            );
          },
          knitrInlineR,
        );

        if (wrapRegions) {
          const regionId = makeRegionId(relFile, chunk.chunkIndex);
          fileRegions.push({
            regionId,
            chunkIndex: chunk.chunkIndex,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            sectionIds: [],
          });
          const safeFile = escapeCommentAttr(relFile);
          pieces.push(
            makeRawHtmlBlock(`${MARKERS.regionStartPrefix} file="${safeFile}" region="${regionId}"`) +
              instrumented +
              makeRawHtmlBlock(`${MARKERS.regionEndPrefix} file="${safeFile}" region="${regionId}"`),
          );
        } else {
          pieces.push(instrumented);
        }
      }
    }

    activeStack.delete(canonical);
    return pieces.join("\n\n");
  }

  const body = expandFile(rootAbsPath, true);
  const shadowContent = (rootFrontmatterRaw ?? "") + "\n" + body + "\n";

  const watchedQmdFiles = Array.from(watchedQmdSet);
  const watchedBibFiles = Array.from(watchedBibSet);
  const watchedCssFiles = Array.from(watchedCssSet);
  const watchedFiles = Array.from(
    new Set([...watchedQmdFiles, ...watchedBibFiles, ...watchedCssFiles]),
  );

  return {
    shadowContent,
    rootAbsPath,
    rootRelFile,
    docDir,
    projectDir,
    serveRoot,
    targetFormat,
    watchedFiles,
    watchedQmdFiles,
    watchedBibFiles,
    watchedCssFiles,
    regions,
    knitrInlineR,
    cells,
    inlineSources,
  };
}

function extractTitleFromQmd(absPath: string): string | undefined {
  try {
    const raw = normalizeLineEndings(readFileSync(absPath, "utf8"));
    const { frontmatter, chunks } = splitByIncludes(raw, true);
    if (frontmatter) {
      try {
        const parsed = YAML.parse(frontmatter.yaml) as Record<string, unknown> | null;
        if (parsed && typeof parsed.title === "string" && parsed.title.trim()) {
          return parsed.title.trim();
        }
      } catch {
        // Ignore malformed YAML
      }
    }
    for (const chunk of chunks) {
      if (chunk.type === "prose") {
        const h1 = chunk.content.match(/^#\s+(.+?)(?:\s*\{[^}]*\})?\s*$/m);
        if (h1?.[1]?.trim()) {
          return h1[1].trim();
        }
      }
    }
  } catch {
    // Ignore unreadable file
  }
  return undefined;
}

/**
 * Build instrumented shadow documents for every `.qmd` page in a Quarto website or book project,
 * normalizing all file/region/cell keys relative to `project.projectDir`.
 */
export function buildProjectShadow(project: QuartoProjectInfo): ProjectShadowBuildResult {
  if (project.inputFiles.length === 0) {
    throw new Error(`No renderable .qmd files found in Quarto project: ${project.projectDir}`);
  }

  const serveRoot = findServeRoot(project.projectDir, project.projectDir);
  const pages: Record<string, PageShadowEntry> = {};
  const pageOrder: string[] = [];
  const pageRoutes: PageRouteInfo[] = [];
  const fileToRoutes: Record<string, string[]> = {};

  const watchedQmdSet = new Set<string>();
  const watchedBibSet = new Set<string>(project.bibFiles);
  const watchedCssSet = new Set<string>(project.cssFiles);
  const watchedExtraSet = new Set<string>();
  if (project.configPath && existsSync(project.configPath)) {
    watchedExtraSet.add(project.configPath);
  }

  for (const pageAbs of project.inputFiles) {
    const route = computePageRoute(project.projectDir, pageAbs);
    const sourceFile = toPosixRel(project.projectDir, pageAbs);
    const shadow = buildShadowDocument(pageAbs, { keyRootDir: project.projectDir });
    const title = extractTitleFromQmd(pageAbs);

    const pageFiles = shadow.watchedQmdFiles.map((abs) => toPosixRel(project.projectDir, abs));
    pages[route] = {
      route,
      sourceFile,
      absPath: pageAbs,
      title,
      shadow,
    };
    pageOrder.push(route);
    pageRoutes.push({
      route,
      sourceFile,
      title,
      files: pageFiles,
    });

    for (const rel of pageFiles) {
      const list = (fileToRoutes[rel] ??= []);
      if (!list.includes(route)) {
        list.push(route);
      }
    }
    for (const f of shadow.watchedQmdFiles) watchedQmdSet.add(f);
    for (const f of shadow.watchedBibFiles) watchedBibSet.add(f);
    for (const f of shadow.watchedCssFiles) watchedCssSet.add(f);
  }

  const defaultRoute = "index.html" in pages ? "index.html" : pageOrder[0]!;
  const watchedQmdFiles = Array.from(watchedQmdSet);
  const watchedBibFiles = Array.from(watchedBibSet);
  const watchedCssFiles = Array.from(watchedCssSet);
  const watchedFiles = Array.from(
    new Set([...watchedQmdFiles, ...watchedBibFiles, ...watchedCssFiles, ...watchedExtraSet]),
  );

  return {
    project,
    serveRoot,
    pages,
    pageOrder,
    defaultRoute,
    pageRoutes,
    fileToRoutes,
    watchedFiles,
    watchedQmdFiles,
    watchedBibFiles,
    watchedCssFiles,
  };
}

/**
 * Remove stale `prozen-shadow-*` / `.prozen-shadow-*` files/directories left behind from crashed sessions.
 */
export function pruneStaleShadowFiles(docDir: string): void {
  try {
    const entries = readdirSync(docDir);
    for (const name of entries) {
      if (name.startsWith("prozen-shadow-") || name.startsWith(".prozen-shadow-")) {
        rmSync(join(docDir, name), { recursive: true, force: true });
      }
    }
  } catch {
    // Best-effort cleanup
  }
}

export function cleanupPathsList(paths: string[]): void {
  for (const p of paths) {
    try {
      rmSync(p, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}

export interface RunPass1Options {
  rootPath: string;
  luaFilterContent: string;
  extraQuartoArgs?: string[];
  quartoBin?: string;
  /** Where to keep Pass-1 rendered support assets (`_files/`): "tmp" (default) or "adjacent" */
  cacheLoc?: CacheLocation;
  /** Read/write persistent Pass-1 cache on disk (default: true when cacheLoc === "tmp") */
  useCache?: boolean;
  /** Force a fresh Pass-1 render even if a persistent cache exists */
  forceRender?: boolean;
  /** Optional: reuse an already rendered HTML file without invoking Quarto */
  reuseHtmlPath?: string;
  onLog?: (line: string) => void;
}

export interface RunFullRenderOptions {
  rootPath: string;
  /** Optional custom shell command (e.g. `julia --project -e 'using Archer; make_targets()'`) */
  renderCmd?: string;
  quartoBin?: string;
  extraQuartoArgs?: string[];
  cwd?: string;
  onLog?: (line: string) => void;
}

/**
 * Run a real full Quarto render (or custom `--render-cmd`) that produces the
 * document's actual final output file (e.g., self-contained HTML).
 */
export async function runFullQuartoRender(
  options: RunFullRenderOptions,
): Promise<{ durationMs: number }> {
  const started = performance.now();
  const rootAbsPath = resolve(options.rootPath);
  if (!existsSync(rootAbsPath)) {
    throw new Error(`Quarto document not found: ${rootAbsPath}`);
  }

  let cmd: string[];
  let cwd: string;
  if (options.renderCmd && options.renderCmd.trim()) {
    cmd =
      process.platform === "win32"
        ? ["cmd", "/c", options.renderCmd]
        : ["sh", "-c", options.renderCmd];
    cwd = options.cwd ?? process.cwd();
  } else {
    const quartoBin = options.quartoBin ?? "quarto";
    cmd = [quartoBin, "render", rootAbsPath, ...(options.extraQuartoArgs ?? [])];
    cwd = options.cwd ?? dirname(rootAbsPath);
  }

  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdoutText, stderrText, exitCode] = await Promise.all([
    typeof proc.stdout === "object" && proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
    typeof proc.stderr === "object" && proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
    proc.exited,
  ]);

  if (options.onLog && stderrText.trim()) {
    options.onLog(stderrText.trim());
  }

  if (exitCode !== 0) {
    const detail = (stderrText || stdoutText || `exit code ${exitCode}`).trim();
    throw new Error(`Full render failed (exit ${exitCode}):\n${detail}`);
  }

  return { durationMs: Math.round(performance.now() - started) };
}

function moveDirSafe(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch {
    // Cross-device move (EXDEV) fallback
    cpSync(src, dest, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
}

/**
 * Execute Pass 1: build instrumented shadow `.qmd`, invoke `quarto render` with
 * `embed-resources: false` and the bundled Lua filter, and return the rendered HTML
 * plus sidecar metadata.
 */
export async function runQuartoPass1(options: RunPass1Options): Promise<QuartoPass1Result> {
  const started = performance.now();
  const shadow = buildShadowDocument(options.rootPath);

  const cacheLoc: CacheLocation = options.cacheLoc ?? "tmp";
  const usePersistentCache = options.useCache !== false && cacheLoc === "tmp";

  if (options.reuseHtmlPath) {
    const resolvedHtml = resolve(options.reuseHtmlPath);
    if (!existsSync(resolvedHtml)) {
      throw new Error(`--reuse-html file not found: ${resolvedHtml}`);
    }
    let htmlMtimeMs = Date.now();
    try {
      htmlMtimeMs = statSync(resolvedHtml).mtimeMs;
    } catch {
      // Fallback to now
    }
    return {
      shadow,
      htmlPath: resolvedHtml,
      htmlContent: readFileSync(resolvedHtml, "utf8"),
      sidecar: null,
      cacheDir: null,
      fromCache: false,
      renderedAtMs: htmlMtimeMs,
      cleanupPaths: [],
      durationMs: Math.round(performance.now() - started),
    };
  }

  if (usePersistentCache && !options.forceRender) {
    const cached = loadPass1Cache(shadow.rootAbsPath);
    if (cached) {
      return {
        shadow,
        htmlPath: join(cached.cacheDir, "pass1.html"),
        htmlContent: cached.htmlContent,
        sidecar: cached.sidecar,
        cacheDir: cached.cacheDir,
        fromCache: true,
        renderedAtMs: cached.renderedAtMs,
        cleanupPaths: [],
        durationMs: Math.round(performance.now() - started),
      };
    }
  }

  const baseName = basename(shadow.rootAbsPath, extname(shadow.rootAbsPath));
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  // IMPORTANT: Do NOT prefix the shadow file with `.` or `_`!
  // Quarto ignores dot/underscore-prefixed files when binding `_quarto.yml` and `_extensions/`.
  const shadowBase = `prozen-shadow-${baseName}-${stamp}`;
  const shadowQmdPath = join(shadow.docDir, `${shadowBase}.qmd`);
  const shadowHtmlPath = join(shadow.docDir, `${shadowBase}.html`);
  const shadowFilesDir = join(shadow.docDir, `${shadowBase}_files`);

  const tmpMetaPath = join(tmpdir(), `prozen-meta-${stamp}.yml`);
  const tmpFilterPath = join(tmpdir(), `prozen-filter-${stamp}.lua`);
  const tmpSidecarPath = join(tmpdir(), `prozen-sidecar-${stamp}.json`);

  writeFileSync(shadowQmdPath, shadow.shadowContent, "utf8");
  writeFileSync(tmpFilterPath, options.luaFilterContent, "utf8");
  writeFileSync(
    tmpMetaPath,
    YAML.stringify({
      "embed-resources": false,
      "self-contained": false,
      "prozen-sidecar-path": tmpSidecarPath,
      format: {
        [shadow.targetFormat]: {
          "embed-resources": false,
          "self-contained": false,
        },
      },
    }),
    "utf8",
  );

  const quartoBin = options.quartoBin ?? "quarto";
  const args = [
    quartoBin,
    "render",
    shadowQmdPath,
    "--to",
    shadow.targetFormat,
    "--metadata-file",
    tmpMetaPath,
    "--lua-filter",
    tmpFilterPath,
    ...(options.extraQuartoArgs ?? []),
  ];

  const cleanupOnError = () => {
    cleanupPathsList([
      shadowQmdPath,
      shadowHtmlPath,
      shadowFilesDir,
      tmpMetaPath,
      tmpFilterPath,
      tmpSidecarPath,
    ]);
  };

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(args, {
      cwd: shadow.docDir,
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    cleanupOnError();
    throw new Error(
      `Failed to spawn '${quartoBin}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const [stdoutText, stderrText, exitCode] = await Promise.all([
    typeof proc.stdout === "object" && proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
    typeof proc.stderr === "object" && proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
    proc.exited,
  ]);

  if (options.onLog && stderrText.trim()) {
    options.onLog(stderrText.trim());
  }

  // Always clean up the shadow .qmd and temp files immediately; keep shadow HTML + _files until exit
  cleanupPathsList([shadowQmdPath, tmpMetaPath, tmpFilterPath]);

  let sidecar: LuaFilterSidecar | null = null;
  if (existsSync(tmpSidecarPath)) {
    try {
      sidecar = JSON.parse(readFileSync(tmpSidecarPath, "utf8")) as LuaFilterSidecar;
    } catch {
      sidecar = null;
    }
    cleanupPathsList([tmpSidecarPath]);
  }

  if (exitCode !== 0) {
    cleanupPathsList([shadowHtmlPath, shadowFilesDir]);
    const detail = (stderrText || stdoutText || `exit code ${exitCode}`).trim();
    throw new Error(`quarto render failed (exit ${exitCode}):\n${detail}`);
  }

  if (!existsSync(shadowHtmlPath)) {
    cleanupPathsList([shadowFilesDir]);
    throw new Error(`quarto render succeeded but expected HTML output was not found: ${shadowHtmlPath}`);
  }

  const htmlContent = readFileSync(shadowHtmlPath, "utf8");

  if (usePersistentCache) {
    cleanupPathsList([shadowHtmlPath]);
    const saved = savePass1Cache(shadow.rootAbsPath, {
      htmlContent,
      sidecar,
      shadowFilesDir: existsSync(shadowFilesDir) ? shadowFilesDir : null,
    });
    return {
      shadow,
      htmlPath: join(saved.cacheDir, "pass1.html"),
      htmlContent,
      sidecar,
      cacheDir: saved.cacheDir,
      fromCache: false,
      renderedAtMs: saved.renderedAtMs,
      // Persistent cache intentionally survives shutdown for instant next launch
      cleanupPaths: [],
      durationMs: Math.round(performance.now() - started),
    };
  }

  if (cacheLoc === "tmp") {
    const cacheDir = join(tmpdir(), `prozen-cache-${stamp}`);
    mkdirSync(cacheDir, { recursive: true });
    // HTML is already cached in memory; remove shadow HTML from the user's working tree
    cleanupPathsList([shadowHtmlPath]);
    if (existsSync(shadowFilesDir)) {
      moveDirSafe(shadowFilesDir, join(cacheDir, basename(shadowFilesDir)));
    }
    return {
      shadow,
      htmlPath: shadowHtmlPath,
      htmlContent,
      sidecar,
      cacheDir,
      fromCache: false,
      renderedAtMs: Date.now(),
      cleanupPaths: [cacheDir],
      durationMs: Math.round(performance.now() - started),
    };
  }

  return {
    shadow,
    htmlPath: shadowHtmlPath,
    htmlContent,
    sidecar,
    cacheDir: null,
    fromCache: false,
    renderedAtMs: Date.now(),
    cleanupPaths: [shadowHtmlPath, shadowFilesDir],
    durationMs: Math.round(performance.now() - started),
  };
}

export function sidecarFilenameForSource(sourceFile: string): string {
  return `${sourceFile.replace(/\\/g, "/").replace(/^\/+/, "").replace(/[/:\\]/g, "__")}.json`;
}

export interface StagedQuartoProject {
  stageDir: string;
  stageOutDir: string;
  sidecarDir: string;
  filterPath: string;
  profileName: string;
  cleanup: () => void;
}

function symlinkOrCopy(src: string, dest: string, isDir: boolean): void {
  try {
    symlinkSync(src, dest, isDir ? "junction" : "file");
  } catch {
    cpSync(src, dest, { recursive: isDir });
  }
}

/**
 * Create an isolated staging copy of a Quarto website/book project where non-page assets
 * (`_extensions`, `_freeze`, data, CSS, images) are symlinked and every renderable `.qmd`
 * page is written with Prozen's pre-execution region/cell/inline instrumentation.
 */
export function stageQuartoProject(
  projectShadow: ProjectShadowBuildResult,
  options: {
    luaFilterContent: string;
    stageDir?: string;
    sidecarDir?: string;
  },
): StagedQuartoProject {
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const rawStageDir = options.stageDir ? resolve(options.stageDir) : join(tmpdir(), `prozen-stage-${stamp}`);
  const rawSidecarDir = options.sidecarDir ? resolve(options.sidecarDir) : join(tmpdir(), `prozen-sidecars-${stamp}`);

  mkdirSync(rawStageDir, { recursive: true });
  mkdirSync(rawSidecarDir, { recursive: true });

  // Canonicalize paths (e.g. macOS `/var/folders` -> `/private/var/folders`) so Quarto's
  // Deno KV project cache and Pandoc input-file prefix matching never traverse symlinks.
  const stageDir = realpathSync(rawStageDir);
  const sidecarDir = realpathSync(rawSidecarDir);
  const stageOutRel = "_prozen_out";
  const stageOutDir = join(stageDir, stageOutRel);
  const filterPath = join(sidecarDir, "prozen-filter.lua");
  const profileName = "prozen";

  const projectDir = resolve(projectShadow.project.projectDir);
  const realOutDirAbs = resolve(projectDir, projectShadow.project.outputDirRel);

  // Map every page's relative POSIX path -> instrumented shadow content
  const instrumentedByRel = new Map<string, string>();
  // Track every directory (relative to projectDir, "" for root) that contains a staged .qmd page
  const materializedDirs = new Set<string>([""]);

  for (const entry of Object.values(projectShadow.pages)) {
    const rel = entry.sourceFile.replace(/\\/g, "/").replace(/^\/+/, "");
    instrumentedByRel.set(rel, entry.shadow.shadowContent);
    const parts = rel.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]}` : parts[i]!;
      materializedDirs.add(cur);
    }
  }

  const skipNames = new Set([
    ".git",
    ".jj",
    ".quarto",
    stageOutRel,
    `_quarto-${profileName}.yml`,
    ".prozen-filter.lua",
  ]);

  const populateDir = (relDir: string) => {
    const srcDir = relDir ? join(projectDir, relDir) : projectDir;
    const dstDir = relDir ? join(stageDir, relDir) : stageDir;
    mkdirSync(dstDir, { recursive: true });

    let entries: string[];
    try {
      entries = readdirSync(srcDir);
    } catch {
      return;
    }

    for (const name of entries) {
      if (skipNames.has(name) || name.startsWith("prozen-shadow-")) continue;
      const srcAbs = join(srcDir, name);
      if (resolve(srcAbs) === realOutDirAbs) continue;

      const childRel = relDir ? `${relDir}/${name}` : name;
      const dstAbs = join(dstDir, name);

      if (instrumentedByRel.has(childRel)) {
        writeFileSync(dstAbs, instrumentedByRel.get(childRel)!, "utf8");
        continue;
      }

      let st;
      try {
        st = statSync(srcAbs);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        if (materializedDirs.has(childRel)) {
          populateDir(childRel);
        } else if (relDir === "" && name === "_freeze") {
          // Copy `_freeze/` instead of symlinking so Quarto can read existing freeze caches
          // without ever writing instrumented `prozen:region-*` markers back into the user's repo.
          cpSync(srcAbs, dstAbs, { recursive: true });
        } else {
          symlinkOrCopy(srcAbs, dstAbs, true);
        }
      } else {
        symlinkOrCopy(srcAbs, dstAbs, false);
      }
    }
  };

  populateDir("");

  // Write bundled Lua filter and Quarto profile overlay
  writeFileSync(filterPath, options.luaFilterContent, "utf8");
  const targetFormat = projectShadow.project.targetFormat || "html";
  const profileObj: Record<string, unknown> = {
    project: {
      "output-dir": stageOutRel,
    },
    "embed-resources": false,
    "self-contained": false,
    "prozen-sidecar-dir": sidecarDir,
    "prozen-stage-root": stageDir,
    filters: [filterPath],
    format: {
      [targetFormat]: {
        "embed-resources": false,
        "self-contained": false,
      },
    },
  };
  writeFileSync(join(stageDir, `_quarto-${profileName}.yml`), YAML.stringify(profileObj), "utf8");

  return {
    stageDir,
    stageOutDir,
    sidecarDir,
    filterPath,
    profileName,
    cleanup: () => {
      cleanupPathsList([stageDir, sidecarDir]);
    },
  };
}

export interface RunProjectPass1Options {
  project: QuartoProjectInfo;
  luaFilterContent: string;
  extraQuartoArgs?: string[];
  quartoBin?: string;
  useCache?: boolean;
  forceRender?: boolean;
  /** Reuse an already-rendered `_site` / `_book` directory without invoking Quarto */
  reuseSiteDir?: string;
  onLog?: (line: string) => void;
}

export interface QuartoProjectPass1Result {
  projectShadow: ProjectShadowBuildResult;
  /** Directory containing the rendered output site (`index.html`, `site_libs/`, `*_files/`, etc.) */
  siteDir: string;
  /** Route -> rendered Pass-1 HTML content */
  pagesHtml: Record<string, string>;
  /** Route -> parsed Lua filter sidecar (null when reused without sidecars) */
  sidecars: Record<string, LuaFilterSidecar | null>;
  fromCache: boolean;
  renderedAtMs: number;
  pageRenderedAtMs: Record<string, number>;
  cleanupPaths: string[];
  durationMs: number;
}

function readSidecarSafe(sidecarPath: string): LuaFilterSidecar | null {
  if (!existsSync(sidecarPath)) return null;
  try {
    return JSON.parse(readFileSync(sidecarPath, "utf8")) as LuaFilterSidecar;
  } catch {
    return null;
  }
}

/**
 * Execute Pass 1 for a whole Quarto website/book project.
 * Supports `--reuse-site`, persistent site-level Pass-1 caching, or fresh staged `quarto render`.
 */
export async function runQuartoProjectPass1(
  options: RunProjectPass1Options,
): Promise<QuartoProjectPass1Result> {
  const started = performance.now();
  const projectShadow = buildProjectShadow(options.project);
  const usePersistentCache = options.useCache !== false;

  if (options.reuseSiteDir) {
    const resolvedSite = resolve(options.reuseSiteDir);
    if (!existsSync(resolvedSite)) {
      throw new Error(`--reuse-site directory not found: ${resolvedSite}`);
    }
    const pagesHtml: Record<string, string> = {};
    const sidecars: Record<string, LuaFilterSidecar | null> = {};
    const pageRenderedAtMs: Record<string, number> = {};
    let maxMtime = 0;

    for (const route of projectShadow.pageOrder) {
      const htmlPath = join(resolvedSite, route);
      if (!existsSync(htmlPath)) {
        throw new Error(
          `Expected rendered page "${route}" not found in --reuse-site directory: ${resolvedSite}`,
        );
      }
      pagesHtml[route] = readFileSync(htmlPath, "utf8");
      sidecars[route] = null;
      let mtime = Date.now();
      try {
        mtime = statSync(htmlPath).mtimeMs;
      } catch {
        // Fallback to now
      }
      pageRenderedAtMs[route] = mtime;
      if (mtime > maxMtime) maxMtime = mtime;
    }

    return {
      projectShadow,
      siteDir: resolvedSite,
      pagesHtml,
      sidecars,
      fromCache: false,
      renderedAtMs: maxMtime || Date.now(),
      pageRenderedAtMs,
      cleanupPaths: [],
      durationMs: Math.round(performance.now() - started),
    };
  }

  if (usePersistentCache && !options.forceRender) {
    const cached = loadProjectPass1Cache(options.project.projectDir, projectShadow.pageOrder);
    if (cached) {
      return {
        projectShadow,
        siteDir: cached.siteDir,
        pagesHtml: cached.pagesHtml,
        sidecars: cached.sidecars,
        fromCache: true,
        renderedAtMs: cached.renderedAtMs,
        pageRenderedAtMs: cached.pageRenderedAtMs,
        cleanupPaths: [],
        durationMs: Math.round(performance.now() - started),
      };
    }
  }

  const staged = stageQuartoProject(projectShadow, {
    luaFilterContent: options.luaFilterContent,
  });

  const quartoBin = options.quartoBin ?? "quarto";
  const args = [
    quartoBin,
    "render",
    staged.stageDir,
    "--profile",
    staged.profileName,
    ...(options.extraQuartoArgs ?? []),
  ];

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(args, {
      cwd: staged.stageDir,
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    staged.cleanup();
    throw new Error(
      `Failed to spawn '${quartoBin}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const [stdoutText, stderrText, exitCode] = await Promise.all([
    typeof proc.stdout === "object" && proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
    typeof proc.stderr === "object" && proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
    proc.exited,
  ]);

  if (options.onLog && stderrText.trim()) {
    options.onLog(stderrText.trim());
  }

  if (exitCode !== 0) {
    staged.cleanup();
    const detail = (stderrText || stdoutText || `exit code ${exitCode}`).trim();
    throw new Error(`quarto render project failed (exit ${exitCode}):\n${detail}`);
  }

  const pagesHtml: Record<string, string> = {};
  const sidecars: Record<string, LuaFilterSidecar | null> = {};

  for (const route of projectShadow.pageOrder) {
    const entry = projectShadow.pages[route]!;
    const htmlPath = join(staged.stageOutDir, route);
    if (!existsSync(htmlPath)) {
      staged.cleanup();
      throw new Error(
        `quarto project render succeeded but expected page "${route}" was not found in ${staged.stageOutDir}`,
      );
    }
    pagesHtml[route] = readFileSync(htmlPath, "utf8");
    sidecars[route] = readSidecarSafe(
      join(staged.sidecarDir, sidecarFilenameForSource(entry.sourceFile)),
    );
  }

  if (usePersistentCache) {
    const saved = saveProjectPass1Cache(options.project.projectDir, {
      projectType: options.project.projectType,
      outputDirRel: options.project.outputDirRel,
      siteSrcDir: staged.stageOutDir,
      pageOrder: projectShadow.pageOrder,
      sidecars,
      moveSiteDir: true,
    });
    staged.cleanup();
    const pageRenderedAtMs: Record<string, number> = {};
    for (const r of projectShadow.pageOrder) pageRenderedAtMs[r] = saved.renderedAtMs;
    return {
      projectShadow,
      siteDir: saved.siteDir,
      pagesHtml,
      sidecars,
      fromCache: false,
      renderedAtMs: saved.renderedAtMs,
      pageRenderedAtMs,
      cleanupPaths: [],
      durationMs: Math.round(performance.now() - started),
    };
  }

  const tempSiteDir = join(tmpdir(), `prozen-site-${process.pid}-${Date.now().toString(36)}`);
  moveDirSafe(staged.stageOutDir, tempSiteDir);
  staged.cleanup();
  const now = Date.now();
  const pageRenderedAtMs: Record<string, number> = {};
  for (const r of projectShadow.pageOrder) pageRenderedAtMs[r] = now;

  return {
    projectShadow,
    siteDir: tempSiteDir,
    pagesHtml,
    sidecars,
    fromCache: false,
    renderedAtMs: now,
    pageRenderedAtMs,
    cleanupPaths: [tempSiteDir],
    durationMs: Math.round(performance.now() - started),
  };
}

export interface RunProjectPageResyncResult {
  route: string;
  pageEntry: PageShadowEntry;
  htmlContent: string;
  sidecar: LuaFilterSidecar | null;
  renderedAtMs: number;
  durationMs: number;
}

/**
 * Incrementally re-render a single page inside a Quarto website/book project without
 * re-executing unrelated chapters/pages.
 */
export async function runQuartoProjectPageResync(
  project: QuartoProjectInfo,
  route: string,
  options: {
    luaFilterContent: string;
    siteDir: string;
    useCache?: boolean;
    quartoBin?: string;
    extraQuartoArgs?: string[];
    onLog?: (line: string) => void;
  },
): Promise<RunProjectPageResyncResult> {
  const started = performance.now();
  const projectShadow = buildProjectShadow(project);
  const pageEntry = projectShadow.pages[route];
  if (!pageEntry) {
    throw new Error(`Cannot resync unknown project route "${route}"`);
  }

  const staged = stageQuartoProject(projectShadow, {
    luaFilterContent: options.luaFilterContent,
  });

  const quartoBin = options.quartoBin ?? "quarto";
  const targetStagedQmd = join(staged.stageDir, pageEntry.sourceFile);
  const args = [
    quartoBin,
    "render",
    targetStagedQmd,
    "--profile",
    staged.profileName,
    ...(options.extraQuartoArgs ?? []),
  ];

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(args, {
      cwd: staged.stageDir,
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (err) {
    staged.cleanup();
    throw new Error(
      `Failed to spawn '${quartoBin}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const [stdoutText, stderrText, exitCode] = await Promise.all([
    typeof proc.stdout === "object" && proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
    typeof proc.stderr === "object" && proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
    proc.exited,
  ]);

  if (options.onLog && stderrText.trim()) {
    options.onLog(stderrText.trim());
  }

  if (exitCode !== 0) {
    staged.cleanup();
    const detail = (stderrText || stdoutText || `exit code ${exitCode}`).trim();
    throw new Error(`quarto page resync failed for "${route}" (exit ${exitCode}):\n${detail}`);
  }

  const htmlOutPath = join(staged.stageOutDir, route);
  if (!existsSync(htmlOutPath)) {
    staged.cleanup();
    throw new Error(`quarto page resync succeeded but "${route}" was not found in ${staged.stageOutDir}`);
  }

  const htmlContent = readFileSync(htmlOutPath, "utf8");
  const sidecar = readSidecarSafe(
    join(staged.sidecarDir, sidecarFilenameForSource(pageEntry.sourceFile)),
  );

  // Sync rendered per-page `_files/` assets (e.g. `chapters/01-intro_files/`) into active siteDir / cache
  const routeWithoutExt = route.replace(/\.html$/i, "");
  const pageFilesRel = `${routeWithoutExt}_files`;
  const pageFilesSrc = join(staged.stageOutDir, pageFilesRel);
  const hasPageFiles = existsSync(pageFilesSrc);

  let renderedAtMs = Date.now();
  if (options.useCache !== false) {
    const updated = updateProjectPageInCache(project.projectDir, {
      route,
      htmlContent,
      sidecar,
      extraAssetSrcDir: hasPageFiles ? pageFilesSrc : null,
      extraAssetRelDir: hasPageFiles ? pageFilesRel : null,
    });
    if (updated) renderedAtMs = updated.renderedAtMs;
  } else {
    const destHtml = join(options.siteDir, route);
    mkdirSync(dirname(destHtml), { recursive: true });
    writeFileSync(destHtml, htmlContent, "utf8");
    if (hasPageFiles) {
      const destFiles = join(options.siteDir, pageFilesRel);
      rmSync(destFiles, { recursive: true, force: true });
      mkdirSync(dirname(destFiles), { recursive: true });
      cpSync(pageFilesSrc, destFiles, { recursive: true });
    }
  }

  staged.cleanup();
  return {
    route,
    pageEntry,
    htmlContent,
    sidecar,
    renderedAtMs,
    durationMs: Math.round(performance.now() - started),
  };
}

/**
 * Run a real full Quarto project render (`quarto render <projectDir>` or custom `--render-cmd`).
 */
export async function runFullQuartoProjectRender(options: {
  projectDir: string;
  renderCmd?: string;
  quartoBin?: string;
  extraQuartoArgs?: string[];
  onLog?: (line: string) => void;
}): Promise<{ durationMs: number }> {
  const started = performance.now();
  const projectAbs = resolve(options.projectDir);
  let cmd: string[];
  if (options.renderCmd && options.renderCmd.trim()) {
    cmd =
      process.platform === "win32"
        ? ["cmd", "/c", options.renderCmd]
        : ["sh", "-c", options.renderCmd];
  } else {
    const quartoBin = options.quartoBin ?? "quarto";
    cmd = [quartoBin, "render", projectAbs, ...(options.extraQuartoArgs ?? [])];
  }

  const proc = Bun.spawn(cmd, {
    cwd: projectAbs,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdoutText, stderrText, exitCode] = await Promise.all([
    typeof proc.stdout === "object" && proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
    typeof proc.stderr === "object" && proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
    proc.exited,
  ]);

  if (options.onLog && stderrText.trim()) {
    options.onLog(stderrText.trim());
  }

  if (exitCode !== 0) {
    const detail = (stderrText || stdoutText || `exit code ${exitCode}`).trim();
    throw new Error(`Full project render failed (exit ${exitCode}):\n${detail}`);
  }

  return { durationMs: Math.round(performance.now() - started) };
}
