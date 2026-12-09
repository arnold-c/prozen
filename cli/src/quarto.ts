import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import YAML from "yaml";
import {
  type CellInfo,
  type LuaFilterSidecar,
  type RegionInfo,
  MARKERS,
  computeCellHash,
  isCellHidden,
  isFenceClose,
  makeCellId,
  makeRegionId,
  normalizeLineEndings,
  parseExecutableFenceLang,
  parseFenceOpen,
  scanInlineExecutions,
  splitByIncludes,
} from "@prozen/shared";

export interface ShadowBuildResult {
  shadowContent: string;
  rootAbsPath: string;
  rootRelFile: string;
  docDir: string;
  projectDir: string;
  /** Absolute paths of all watched files (.qmd, .bib, .css, .scss) */
  watchedFiles: string[];
  watchedQmdFiles: string[];
  watchedBibFiles: string[];
  watchedCssFiles: string[];
  /** Relative POSIX path (from docDir) -> ordered regions */
  regions: Record<string, RegionInfo[]>;
  /** Keyed by `${relFile}::${cellId}` and also accessible per file */
  cells: Record<string, CellInfo>;
  /** inlineId -> original expression */
  inlineSources: Record<string, string>;
}

export interface QuartoPass1Result {
  shadow: ShadowBuildResult;
  htmlPath: string;
  htmlContent: string;
  sidecar: LuaFilterSidecar | null;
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
  let gitFallback: string | null = null;

  while (true) {
    if (existsSync(join(cur, "_quarto.yml")) || existsSync(join(cur, "_quarto.yaml"))) {
      return cur;
    }
    if (!gitFallback && existsSync(join(cur, ".git"))) {
      gitFallback = cur;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  return gitFallback ?? resolve(docDir);
}

function asStringArray(value: unknown): string[] {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (Array.isArray(value)) {
    return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((s) => s.trim());
  }
  return [];
}

function extractYamlResourcePaths(yamlText: string): { bibs: string[]; css: string[] } {
  const bibs: string[] = [];
  const css: string[] = [];
  if (!yamlText.trim()) return { bibs, css };

  try {
    const parsed = YAML.parse(yamlText) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return { bibs, css };

    bibs.push(...asStringArray(parsed.bibliography));
    css.push(...asStringArray(parsed.css));

    const format = parsed.format;
    if (format && typeof format === "object") {
      for (const fmtVal of Object.values(format as Record<string, unknown>)) {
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

  return { bibs, css };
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
): string {
  const matches = scanInlineExecutions(proseText);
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
): string {
  const lines = normalizeLineEndings(chunkContent).split("\n");
  const outParts: string[] = [];
  let proseBuf: string[] = [];

  const flushProse = () => {
    if (proseBuf.length === 0) return;
    outParts.push(instrumentInlineProse(proseBuf.join("\n"), inlineSources));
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

    proseBuf.push(line);
    i++;
  }

  flushProse();
  return outParts.join("\n");
}

/**
 * Recursively expand `{{< include >}}` directives starting from `rootPath` and
 * produce an instrumented shadow `.qmd` document plus watch/region/cell metadata.
 */
export function buildShadowDocument(rootPath: string): ShadowBuildResult {
  const rootAbsPath = resolve(rootPath);
  if (!existsSync(rootAbsPath)) {
    throw new Error(`Quarto document not found: ${rootAbsPath}`);
  }

  const docDir = dirname(rootAbsPath);
  const projectDir = findProjectDir(docDir);
  const rootRelFile = toPosixRel(docDir, rootAbsPath);

  const watchedQmdSet = new Set<string>();
  const watchedBibSet = new Set<string>();
  const watchedCssSet = new Set<string>();
  const regions: Record<string, RegionInfo[]> = {};
  const cells: Record<string, CellInfo> = {};
  const inlineSources: Record<string, string> = {};

  // Check project-level _quarto.yml for bibliography / css
  for (const cfgName of ["_quarto.yml", "_quarto.yaml"]) {
    const cfgPath = join(projectDir, cfgName);
    if (existsSync(cfgPath)) {
      const { bibs, css } = extractYamlResourcePaths(readFileSync(cfgPath, "utf8"));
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
  const activeStack = new Set<string>();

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

  function expandFile(absPath: string, isRoot: boolean, includedFrom?: { file: string; line: number }): string {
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

    const raw = normalizeLineEndings(readFileSync(canonical, "utf8"));
    const relFile = toPosixRel(docDir, canonical);
    const { frontmatter, chunks } = splitByIncludes(raw, true);

    if (frontmatter) {
      if (isRoot) {
        rootFrontmatterRaw = `---\n${frontmatter.yaml}\n---\n`;
      }
      const { bibs, css } = extractYamlResourcePaths(frontmatter.yaml);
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

    const fileRegions = (regions[relFile] ??= []);
    const cellOccurrences = new Map<string, number>();
    const pieces: string[] = [];

    for (const chunk of chunks) {
      if (chunk.type === "include") {
        const targetAbs = resolveIncludeTarget(canonical, chunk.targetPath);
        pieces.push(expandFile(targetAbs, false, { file: relFile, line: chunk.line }));
      } else {
        const regionId = makeRegionId(relFile, chunk.chunkIndex);
        fileRegions.push({
          regionId,
          chunkIndex: chunk.chunkIndex,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          sectionIds: [],
        });

        const instrumented = instrumentProseChunk(
          chunk.content,
          relFile,
          cellOccurrences,
          cells,
          inlineSources,
        );

        const safeFile = escapeCommentAttr(relFile);
        pieces.push(
          makeRawHtmlBlock(`${MARKERS.regionStartPrefix} file="${safeFile}" region="${regionId}"`) +
            instrumented +
            makeRawHtmlBlock(`${MARKERS.regionEndPrefix} file="${safeFile}" region="${regionId}"`),
        );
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
    watchedFiles,
    watchedQmdFiles,
    watchedBibFiles,
    watchedCssFiles,
    regions,
    cells,
    inlineSources,
  };
}

/**
 * Remove stale `.prozen-shadow-*` files/directories left behind from crashed sessions.
 */
export function pruneStaleShadowFiles(docDir: string): void {
  try {
    const entries = readdirSync(docDir);
    for (const name of entries) {
      if (name.startsWith(".prozen-shadow-")) {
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
  /** Optional: reuse an already rendered HTML file without invoking Quarto */
  reuseHtmlPath?: string;
  onLog?: (line: string) => void;
}

/**
 * Execute Pass 1: build instrumented shadow `.qmd`, invoke `quarto render` with
 * `embed-resources: false` and the bundled Lua filter, and return the rendered HTML
 * plus sidecar metadata.
 */
export async function runQuartoPass1(options: RunPass1Options): Promise<QuartoPass1Result> {
  const started = performance.now();
  const shadow = buildShadowDocument(options.rootPath);

  if (options.reuseHtmlPath) {
    const resolvedHtml = resolve(options.reuseHtmlPath);
    if (!existsSync(resolvedHtml)) {
      throw new Error(`--reuse-html file not found: ${resolvedHtml}`);
    }
    return {
      shadow,
      htmlPath: resolvedHtml,
      htmlContent: readFileSync(resolvedHtml, "utf8"),
      sidecar: null,
      cleanupPaths: [],
      durationMs: Math.round(performance.now() - started),
    };
  }

  const baseName = basename(shadow.rootAbsPath, extname(shadow.rootAbsPath));
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const shadowBase = `.prozen-shadow-${baseName}-${stamp}`;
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
    }),
    "utf8",
  );

  const quartoBin = options.quartoBin ?? "quarto";
  const args = [
    quartoBin,
    "render",
    shadowQmdPath,
    "--to",
    "html",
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
  return {
    shadow,
    htmlPath: shadowHtmlPath,
    htmlContent,
    sidecar,
    cleanupPaths: [shadowHtmlPath, shadowFilesDir],
    durationMs: Math.round(performance.now() - started),
  };
}
