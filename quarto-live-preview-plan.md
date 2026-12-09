# Quarto Live Prose Previewer — Architecture & Implementation Plan

## 1. Goal & Problem Statement

Build a standalone, reusable CLI tool and lightweight editor bridge that provides **keystroke-level (~10–30 ms) live prose preview in Chrome** for any Quarto HTML document — with **zero code-engine execution** (Julia, R, Python) while editing prose, while preserving **100% of Quarto's rendered HTML**:

- Custom themes, CSS, and Quarto extensions (e.g., zoomable figure lightboxes, dark/light toggles, offline fuzzy search, sidebar TOC)
- Interactive figures and HTML/JS widgets (Plotly, Observable, WGLMakie, inline SVG diagrams) without resetting zoom/pan/hover state
- Working cross-reference links (`@fig-*`, `@tbl-*`, `@eq-*`, `@sec-*`) and citations (`[@key]`, `@key`) with hover tooltips
- Fast LaTeX math rendering (KaTeX) with preserved equation numbering

### Why existing Quarto features aren't enough
- **`quarto preview`** re-runs the document's execution engine on save whenever any `{{< include >}}` file changes.
- **`freeze: auto`** operates at the whole-document level (after includes are expanded), so editing prose in *any* included section invalidates the freeze and triggers re-execution. **`freeze: true`** skips re-execution by reusing frozen intermediate markdown, which ignores prose edits too.
- **`cache: true`** still starts the language engine on every render and does not cache inline expressions or heavy setup chunks cleanly.
- **Pure Markdown previewers** (like `mddog`, Obsidian, or IDE markdown previews) cannot preserve Quarto's rendered outputs, cross-reference numbering, bibliography, themes, or interactive HTML widgets.

### Core Paradigm: "Pass 1 + Hydrated Live DOM"
1. **Pass 1 (Cold / Sync):** Run `quarto render` once on an instrumented shadow copy of the document. Quarto's own engine executes all code cells, builds all figures/tables/widgets, resolves all cross-references and citations, and renders the full HTML. Alongside it, extract a compact **manifest JSON** mapping source files → DOM regions, code hashes → rendered outputs, and reference IDs → display labels.
2. **Pass 2+ (Live Typing Loop):** A local dev server serves the Pass-1 HTML with an injected browser runtime. As you type in Neovim (or edit/autosave in Positron or Zed), only the single active `.qmd` buffer is re-parsed in the browser (~10–20 ms) against the Pass-1 manifest and surgically DOM-morphed into its section — **preserving unchanged plot, figure, and table DOM nodes untouched**.

### Explicit Non-Goals
- Not a replacement for `quarto render` for final publication / self-contained HTML builds.
- Not a full re-implementation of Pandoc, CSL bibliography engines, or Quarto's cross-reference numbering (Pass 1 remains the source of truth; the live patcher reuses Pass-1 labels and gently marks newly added items until the next sync).
- Not a terminal rasterizer (browser rendering is required to keep interactive JS plots, hover tooltips, lightboxes, and CSS layouts alive).

---

## 2. High-Level Architecture

```text
PASS 1 (initial launch, or background re-sync on demand)
  target.qmd + {{< include >}}s
        │
        ▼  Shadow instrumenter (sentinels + source-file markers)
  .qhot-shadow-target.qmd
        │
        ▼  quarto render (--lua-filter + dev metadata: embed-resources: false)
  target.html  +  preview-manifest.json
  (full theme, lightbox, interactive plots, #refs, cross-refs, code outputs)

LIVE TYPING LOOP (~10–30 ms per keystroke; 0 ms Julia/R/Python; 0 ms Pandoc)
  ┌───────────────────────────┐
  │ Neovim (Lua plugin, WS)   │──┐  buffer_update { file, content, cursorLine }
  │ Positron/VSCode (ext, WS) │──┼──► Local Dev Server (HTTP + WS)
  │ Zed / Any (OS file watch) │──┘           │
  └───────────────────────────┘              ▼  patch_file { file, content, cursorLine }
                                  ┌───────────────────────────────┐
                                  │ Chrome (Pass-1 HTML + Client) │
                                  │  1. Swap cached {code} blocks │
                                  │     & inline code by hash     │
                                  │  2. Resolve @xrefs & [@cites] │
                                  │     from preview-manifest     │
                                  │  3. Render section prose +    │
                                  │     KaTeX (~5–15 ms)          │
                                  │  4. DOM-morph active section  │
                                  │     while preserving live     │
                                  │     plot/figure/table nodes   │
                                  └───────────────────────────────┘
```

---

## 3. Detailed Technical Design

### 3.1 Pass-1 Shadow Instrumentation (Engine-Agnostic)

To support **Julia, R, Python, and any future Quarto engine** without writing custom language evaluators, Pass 1 instruments a temporary shadow copy of the document before handing it to `quarto render`:

1. **Recursive `{{< include >}}` expansion & file boundary tracking:**
   - Parse `target.qmd` and recursively resolve `{{< include relpath >}}` directives (handling relative paths identically to Quarto, with a cycle guard).
   - Record every discovered source file in the watch list (plus referenced `.bib`, CSS, and optional setup files).
   - Wrap each included file's content (and each contiguous prose chunk of the root file between includes) with lightweight marker comments:
     ```markdown
     ```{=html}
     <!-- qhot:region-start file="sections/_results-fit.qmd" region="r_01" -->
     ```
     ...file contents...
     ```{=html}
     <!-- qhot:region-end file="sections/_results-fit.qmd" region="r_01" -->
     ```
     ```
   - A bundled **Quarto Lua filter** also propagates `data-qhot-file` / `data-qhot-region` attributes onto top-level `<section>` blocks where clean, so Quarto's section nesting and TOC generation remain 100% undisturbed.

2. **Fenced executable code blocks (` ```{lang} `):**
   - Detect executable Quarto code fences (` ```{julia}`, ```` ````{python} ````, `{r}`, etc. — respecting fence length ≥ 3 and ignoring escaped `{{lang}}` or plain `{.julia}` display blocks).
   - Compute `hash = sha256(normalized_cell_source)` (and occurrence index `hash#k` if the identical cell appears more than once).
   - Skip wrapping cells with `#| include: false` (setup cells produce no visible DOM; they still execute normally in Pass 1).
   - Wrap visible executable cells with raw-HTML sentinel comments immediately before and after the cell:
     ```markdown
     ```{=html}
     <!-- qhot:cell-start id="c_<hash>_<k>" -->
     ```
     ```{julia}
     ...original cell...
     ```
     ```{=html}
     <!-- qhot:cell-end id="c_<hash>_<k>" -->
     ```
     ```
   - Because Quarto's own engine runs the cell, everything rendered between `qhot:cell-start` and `qhot:cell-end` in the resulting HTML — static figures, tables, `#| output: asis` markdown, cross-ref captions, Plotly/Observable widgets — is captured verbatim.

3. **Inline executable code (`` `{lang} expr` ``):**
   - Outside of fenced code blocks, YAML frontmatter, display/inline math (`$...$`, `$$...$$`), HTML tags/attributes, and raw HTML blocks, wrap inline code expressions in a Pandoc span:
     ```markdown
     [`{julia} estimate_interval(:mosquito_to_human_ratio)`]{.qhot-inline data-qhot-hash="i_<hash>"}
     ```
   - Quarto evaluates the inline expression inside the span, and Pandoc emits:
     ```html
     <span class="qhot-inline" data-qhot-hash="i_<hash>">2.19 (90% CrI 2.03–2.35)</span>
     ```
   - *(Edge cases where Pandoc spans are invalid — e.g., inside raw HTML or LaTeX math — are skipped safely and left static until Pass-1 re-sync.)*

4. **Shadow file placement, dev overrides, and cleanup:**
   - Write the shadow file in the **same directory** as `target.qmd` (e.g., `.qhot-shadow-<basename>.qmd`) so all relative paths (`../`, `_extensions/`, `_quarto.yml`, `.bib`, figure paths) resolve identically.
   - Pass a temporary `--metadata-file` to `quarto render` with dev overrides (never mutating the user's files):
     - `embed-resources: false` (prevents multi-second base64 encoding of large assets during preview)
     - `--lua-filter <bundled-qhot-filter.lua>`
   - Clean up shadow files on `SIGINT`/`SIGTERM`/normal exit, and prune any stale `.qhot-shadow-*` files on startup.

---

### 3.2 Manifest Schema (`preview-manifest.json`)

After Pass 1 completes, the CLI scrapes the rendered HTML (combining any metadata emitted by the Lua filter + parsed `.bib` entries) into a JSON manifest:

```json
{
  "version": 1,
  "rootFile": "chimoio-short-paper.qmd",
  "projectDir": "/abs/path/to/docs",
  "docDir": "/abs/path/to/docs/short-paper",
  "renderedAt": "2026-12-09T22:00:00Z",
  "watchedFiles": [
    "chimoio-short-paper.qmd",
    "sections/_results-fit.qmd",
    "../paper/references.bib"
  ],
  "regions": {
    "sections/_results-fit.qmd": [
      { "regionId": "r_07", "sectionIds": ["sec-fit"] }
    ]
  },
  "cells": {
    "c_9f3a12_0": { "hash": "9f3a12", "occurrence": 0 }
  },
  "inlines": {
    "i_4b8e01": {
      "html": "2.19 (90% CrI 2.03–2.35)",
      "source": "estimate_interval(:mosquito_to_human_ratio)"
    }
  },
  "xrefs": {
    "fig-cases": { "type": "fig", "label": "Figure 3", "href": "#fig-cases" },
    "tbl-estimates": { "type": "tbl", "label": "Table 2", "href": "#tbl-estimates" },
    "eq-thermal-forms": { "type": "eq", "label": "Equation 1", "number": "1", "href": "#eq-thermal-forms" },
    "sec-fit": { "type": "sec", "label": "Section 3.2", "href": "#sec-fit" }
  },
  "citations": {
    "mordecai2013": {
      "inline": "Mordecai et al. (2013)",
      "paren": "Mordecai et al., 2013",
      "href": "#ref-mordecai2013",
      "hoverHtml": "<div class=\"csl-entry\">Mordecai, E. A., et al. (2013)...</div>"
    }
  }
}
```

- **Citations from `.bib`:** In addition to scraping `#refs .csl-entry` for already-cited entries, parse the bibliography file(s) declared in frontmatter once at startup. Any *newly typed* citation key that exists in `.bib` immediately resolves to an approximate `(Author, Year)` citation while typing, and receives exact CSL formatting on the next Pass-1 sync.

---

### 3.3 Local Dev Server & Editor-Agnostic Protocol

The CLI runs a lightweight local server bound to `127.0.0.1:<port>` (auto-selecting a free port or honoring `--port`).

#### Port Discovery Lockfile
Write a tiny JSON lockfile (e.g., `$XDG_RUNTIME_DIR/qhot/sessions.json` or `~/.cache/qhot/sessions.json`) mapping canonical paths of watched files/directories → `{ port, pid, rootFile, startedAt }`. Any editor plugin automatically discovers the right running server for the current buffer with zero manual configuration.

#### HTTP Endpoints
- `GET /` — Serves the Pass-1 HTML with `<script src="/__qhot/client.js">` and `<link rel="stylesheet" href="/__qhot/client.css">` injected right before `</body>`.
- `GET /__qhot/manifest.json` — Serves the current manifest.
- `GET /__qhot/*` — Serves bundled client JS/CSS and vendored KaTeX assets (if the document doesn't already load KaTeX).
- `GET /*` — Serves static assets relative to `docDir` (and allows safe resolution of `../` paths within `projectDir`, e.g., figures, CSS, fonts).
- `POST /api/buffer` — HTTP alternative to WS for simple editor hooks.
- `POST /api/cursor` — Optional cursor-line sync.
- `POST /api/resync` — Triggers a background Pass-1 `quarto render` (coalesced / single-flight; never blocks live typing).
- `GET /api/health` — Returns server status, current sync state, and watched files.

#### WebSocket Protocol (`/__qhot/ws`)
Unified JSON message schema for both editor clients and browser tabs:

- **Editor → Server:**
  - `{ "type": "hello", "role": "editor", "editor": "nvim" }`
  - `{ "type": "buffer_update", "file": "/abs/path/sections/_results-fit.qmd", "content": "...", "cursorLine": 47 }`
  - `{ "type": "cursor_move", "file": "/abs/path/sections/_results-fit.qmd", "line": 47 }`
  - `{ "type": "resync_request" }`
- **Server → Browser:**
  - `{ "type": "patch_file", "file": "sections/_results-fit.qmd", "content": "...", "cursorLine": 47 }`
  - `{ "type": "scroll_to", "file": "sections/_results-fit.qmd", "line": 47 }`
  - `{ "type": "sync_started" }`
  - `{ "type": "sync_complete", "manifest": { ... } }` *(triggers clean HTML/manifest refresh while preserving scroll position)*
  - `{ "type": "sync_error", "message": "..." }`

#### File-Watcher Fallback
Always active alongside the WS API. Watches all `watchedFiles` via OS file-system events:
- If an editor **without** a plugin (e.g., Zed) writes to a watched `.qmd`, the watcher reads the file and broadcasts `patch_file` — identical fast path (~15 ms), no Quarto re-run.
- If a watched `.css` file changes, hot-reloads `<link rel="stylesheet">` in place without a full reload.
- If a watched `.bib` file changes, re-parses `.bib` and pushes an updated citation table to the browser.

---

### 3.4 Browser Client Runtime

Bundled as a single self-contained JS module (`client.js`) injected into the Pass-1 HTML.

#### 1. Incremental Section Compiler (`~5–15 ms`)
Uses `markdown-it` with focused Quarto syntax plugins operating **only on the edited file's text**:
- **Code block interception:** Matches executable fences (` ```{lang} `). Computes `sha256(code)` + occurrence index:
  - If `#| include: false` → emits nothing.
  - If hash exists in Pass-1 live cell cache → emits `<div class="qhot-cell-slot" data-qhot-cell-id="c_<hash>_<k>"></div>`.
  - If hash is new/edited → emits an unobtrusive styled placeholder `<div class="qhot-unsynced-cell">Modified/new code block — run Re-sync to evaluate</div>` (and increments the unsynced counter in the status pill).
- **Inline code interception:** Matches `` `{lang} expr` ``:
  - If hash exists in `manifest.inlines` → substitutes cached HTML directly.
  - If new/edited → emits `<span class="qhot-unsynced-inline" title="Run Re-sync to evaluate">[unsynced: expr]</span>`.
- **Cross-references:** Matches `@fig-*`, `@tbl-*`, `@eq-*`, `@sec-*`, `@lst-*`, `@thm-*` (and `[-@...]`) and resolves against `manifest.xrefs` into live `<a href="#..." class="quarto-xref">...</a>` links. Unknown new labels render as styled `[?@fig-new]` badges.
- **Citations:** Matches Pandoc bracketed (`[@k1; @k2]`, `[see @k1, p. 4]`) and in-text (`@k1`) citations, resolving against `manifest.citations` into live `<span class="citation"><a href="#ref-k1">...</a></span>` elements.
- **Math:** Parses `$...$` and `$$...$$ {#eq-...}` and renders via KaTeX with `throwOnError: false` (so half-typed math shows inline red hints instead of crashing). Known `{#eq-...}` labels receive their Pass-1 `\tag{N}`; newly typed labeled equations get `\tag{*}`.
- **Quarto/Pandoc prose constructs:** Attributes (`{#id .class}`), fenced divs (`::: {.callout-note}`, `:::`), pipe tables + `: Caption {#tbl-...}`, footnotes (`[^1]`).
- **Source-line mapping:** Annotates top-level block elements (headings, paragraphs, list items, display math) with `data-qhot-line="<1-based-line>"` for accurate scroll sync.

#### 2. Surgical DOM Morphing with Live Subtree Preservation (`~3–5 ms`)
When patching a region (`<!-- qhot:region-start ... -->` to `<!-- qhot:region-end ... -->`):
1. **Extract live cells:** Before morphing, collect every existing `qhot:cell-start`..`qhot:cell-end` DOM range inside the region into a `Map<cellId, Node[]>` (keeping the *exact* live DOM nodes in memory — Plotly plots, canvas/WebGL contexts, `figure-lightbox.js` listeners, and table elements are never destroyed).
2. **Morph prose:** Run `idiomorph` (or `morphdom`) on the region's prose structure against the newly compiled HTML.
3. **Re-attach live cells:** Replace each `<div class="qhot-cell-slot" data-qhot-cell-id="...">` with its preserved `Node[]` from step 1 (re-wrapping with the `qhot:cell-start`/`end` comment markers so subsequent keystrokes find them again).
4. **Re-bind delegated interactivity:** Use document-level delegated listeners for citation/footnote hover tooltips so newly typed links immediately get popovers without per-node re-initialization.

#### 3. Floating Status Pill & Scroll Sync
- Minimal collapsible pill in the bottom-right corner of Chrome:
  - Connection indicator: `Live (Neovim)` / `Watching files` / `Disconnected`
  - Sync state: `Syncing Quarto…` spinner during background Pass-1 refresh, or `N unsynced` badge when new code/labels exist
  - Action buttons: **Re-sync Quarto** and **Scroll sync: On/Off**
- **Scroll sync:** Maps `cursorLine` to the nearest `[data-qhot-line]` element in the active region and gently scrolls it into view. Automatically pauses for ~2 seconds whenever the user manually scrolls Chrome so it never fights manual reading/inspection.

---

## 4. Editor Integrations

### 4.1 Neovim (Primary — `editors/nvim/`)
Self-contained Lua plugin (~60–100 lines, `lazy.nvim` compatible, no external binaries required):
- Auto-discovers the running server for the current buffer via the lockfile (`sessions.json`).
- Connects over `vim.uv` TCP (lightweight HTTP/WS client in Lua, or persistent stdio/socket helper).
- Autocmds:
  - `TextChanged`, `TextChangedI` (debounced ~50 ms): sends `buffer_update` with full unsaved buffer lines + cursor line.
  - `CursorMoved`, `CursorMovedI` (debounced ~150 ms): sends `cursor_move` when scroll sync is enabled.
  - `BufEnter`: updates active buffer tracking.
- Commands:
  - `:QhotStart [target.qmd]` — starts the CLI server in the background (or attaches to existing one) and opens Chrome.
  - `:QhotSync` — triggers a background Pass-1 `quarto render`.
  - `:QhotScrollSync` — toggles cursor-following scroll sync.
  - `:QhotStop` — stops the attached server.

### 4.2 Positron / VS Code (Secondary — `editors/vscode/`)
Thin TypeScript extension (~80–100 lines) speaking the exact same lockfile + WebSocket protocol:
- `vscode.workspace.onDidChangeTextDocument` (debounced 50 ms) → `buffer_update`.
- `vscode.window.onDidChangeTextEditorSelection` (debounced 150 ms) → `cursor_move`.
- Command Palette entries: `Qhot: Start Preview`, `Qhot: Re-sync Quarto`, `Qhot: Toggle Scroll Sync`.

### 4.3 Zed & Any Other Editor
Works out of the box with **zero plugin** via the CLI's built-in OS file watcher. Pairing with Zed's `autosave: { after_delay: { milliseconds: 200 } }` gives near-instant live updates while typing.

---

## 5. Tech Stack Options

Both options share the exact same **browser client bundle (TypeScript + `markdown-it` + `katex` + `idiomorph`)** and **WebSocket protocol**, so the only decision is the CLI/server implementation language:

| Aspect | Option A: Rust CLI + embedded JS bundle | Option B: TypeScript CLI (Node/Bun) |
|---|---|---|
| **Distribution** | Single static binary (easy Homebrew / Cargo install, `mddog`-style) | `npm` / `bun` global install or compiled Bun binary |
| **Runtime deps** | Zero (besides `quarto`) | Node 20+ or Bun (besides `quarto`) |
| **Development speed** | Moderate (two languages; Rust + TS build step) | Fastest (one language across CLI, browser client, and VS Code/Positron ext) |
| **Performance** | ~1 ms file watch & WS routing | ~2–5 ms file watch & WS routing (indistinguishable to the eye) |

**Recommendation:**
- Choose **Option B (TypeScript + Node/Bun)** if you want the fastest path to a working tool with shared types across server, client, and Positron extension (and optionally bundle into a single executable with `bun build --compile`).
- Choose **Option A (Rust + embedded Vite-built JS bundle)** if single-binary Homebrew distribution and `mddog`-style packaging are a top priority.

---

## 6. Proposed Repository Layout

```text
quarto-live/                       # (pick final repo/CLI name, e.g. qhot / qlive / qpreview)
├── README.md
├── cli/                           # CLI entrypoint, HTTP/WS server, file watcher, lockfile
│   ├── src/
│   │   ├── main.*                 # CLI args: <doc.qmd> [--port] [--no-browser] [--no-sync]
│   │   ├── quarto.ts / .rs        # Shadow instrumenter, Pass-1 runner, temp cleanup
│   │   ├── manifest.ts / .rs      # Pass-1 HTML scraper + BibTeX parser → manifest.json
│   │   ├── server.ts / .rs        # HTTP static/asset server + WS hub + single-flight resync
│   │   └── watcher.ts / .rs       # OS file watcher for .qmd, includes, .bib, .css
├── quarto/
│   └── qhot-filter.lua            # Bundled Lua filter (source-file tagging + xref metadata)
├── client/                        # Browser live-patcher (bundled into single client.js)
│   ├── src/
│   │   ├── index.ts               # WS client, state, status pill, scroll sync
│   │   ├── renderer.ts            # markdown-it + plugins (code hash, xrefs, cites, math, divs)
│   │   ├── morph.ts               # idiomorph wrapper + live cell DOM preservation
│   │   └── styles.css             # Minimal styles for status pill & unsynced badges
│   └── package.json
├── editors/
│   ├── nvim/
│   │   ├── lua/qhot/init.lua      # Neovim plugin (autocmds, WS/HTTP bridge, commands)
│   │   └── plugin/qhot.lua
│   └── vscode/                    # Positron / VS Code extension
│       ├── package.json
│       └── src/extension.ts
└── fixtures/                      # Test Quarto projects (multi-include, math, xrefs, plots)
    ├── basic-paper/
    ├── multi-include-julia/
    └── interactive-plotly/
```

---

## 7. Phased Implementation Roadmap

### Phase 1 — MVP: Pass-1 Runner + Live DOM Patcher (File-Watch Mode)
**Build:**
- CLI command `qhot <doc.qmd>` that discovers `{{< include >}}` files, writes the instrumented shadow `.qmd`, runs Pass-1 `quarto render` (`embed-resources: false`), scrapes `preview-manifest.json`, cleans up shadow files on exit.
- Local HTTP + WebSocket server serving Pass-1 HTML + injected `client.js` + relative assets.
- Browser client: `markdown-it` + KaTeX + cross-ref/citation lookup + code-hash lookup + `idiomorph` preserving live cell DOM subtrees.
- OS file watcher triggering `patch_file` on save.

**Done criteria:**
- Editing prose in an included `_section.qmd` and saving updates Chrome in **<50 ms** with zero engine startup.
- Existing `@fig-*`, `@tbl-*`, `@eq-*`, `@sec-*`, and `[@cite]` links remain clickable and correctly labeled.
- Existing figures, tables, lightboxes, and interactive plots survive prose edits without losing state or re-rendering.

### Phase 2 — Neovim Live-Typing Plugin + Background Re-Sync
**Build:**
- Session lockfile for automatic port discovery.
- Neovim Lua plugin (`editors/nvim/`) streaming unsaved buffers on `TextChanged`/`TextChangedI` (50 ms debounce) and `CursorMoved` (150 ms debounce).
- `:QhotSync` / `POST /api/resync` running Pass-1 `quarto render` in the background (single-flight) without blocking typing, then seamlessly updating the HTML + manifest.
- Floating Chrome status pill (`Live`, `Syncing…`, `N unsynced`, `Re-sync`, `Scroll sync`).
- Cursor-following scroll sync that yields to manual scrolling.

**Done criteria:**
- Typing in Neovim updates Chrome character-by-character (~15–30 ms) **without saving the file**.
- Typing a new `{julia}` / `{python}` / `{r}` expression shows an inline `[unsynced]` badge; running `:QhotSync` evaluates it in the background and swaps in the real value once ready.

### Phase 3 — Quarto Syntax & Interactivity Hardening
**Build:**
- BibTeX parser so newly typed citations from `.bib` resolve immediately while typing.
- Quarto fenced divs (`::: {.callout-note}`, `.column-margin`, custom classes), footnotes, Pandoc pipe-table captions, and multi-heading include files.
- Delegated tooltip/popover handling for newly typed citations & footnotes.
- Live CSS hot-reload on `.css`/`.scss` save.
- Fixture test suite covering interactive Plotly/Observable widgets, custom Quarto extensions/lightboxes, and heavy math documents.

**Done criteria:**
- Real multi-include academic paper (10+ included sections, 200+ inline expressions, 300+ math nodes, BibTeX, custom HTML extension) renders cleanly with near-identical visual output between live-patched DOM and fresh `quarto render`.

### Phase 4 — Positron / VS Code Extension & Packaging
**Build:**
- Thin VS Code / Positron extension (`editors/vscode/`) speaking the same lockfile + WS protocol.
- CLI flags (`--port`, `--no-browser`, `--reuse-html` to attach to an already-rendered HTML without re-running Pass 1 when desired, `--quarto-args` passthrough).
- Packaging & installation docs (`lazy.nvim` snippet, Homebrew/npm/Bun release binary).

---

## 8. Edge Cases & Design Risks Checklist

| Edge Case | Mitigation |
|---|---|
| **Duplicate identical code cells/inlines** | Key cells by `(sha256(code), occurrenceIndex)` so two identical cells don't collide during DOM preservation. |
| **Stateful cells mutating globals** | Works seamlessly for functional/read-only cells; if a cell is edited, mark it `[unsynced]` and rely on `:QhotSync` for accurate downstream re-evaluation. |
| **Root file with prose interleaved between `{{< include >}}`s** | Assign each contiguous root-file chunk its own `regionId` (`r_root_0`, `r_root_1`, …) so editing the root `.qmd` patches only its chunks without disturbing included sections. |
| **Inline code inside raw HTML, attributes, or math** | Lexer skips span-wrapping inside frontmatter, fenced blocks, math (`$`/`$$`), and HTML tags so Pass 1 never produces broken syntax. |
| **Half-typed Markdown/LaTeX mid-keystroke** | KaTeX runs with `throwOnError: false`; unclosed fences/divs gracefully fall back to plain rendering without crashing the client or wiping preserved cells. |
| **Quarto project `_quarto.yml` & `_extensions/`** | Shadow file lives in the original `.qmd`'s directory so Quarto discovers project config and extensions identically; ensure `.qhot-shadow-*` is cleaned on exit and documented for `.gitignore`. |
| **Interactive widgets with `<head>` scripts** | Pass-1 HTML already includes all widget `<head>` scripts/stylesheets; preserving cell DOM nodes keeps widget instances mounted and alive across prose edits. |
| **Large HTML files (e.g., if `embed-resources: true` in extension)** | Pass-1 overrides `embed-resources: false` via temp `--metadata-file` so Pass 1 is fast and browser reloads stay lightweight. |
