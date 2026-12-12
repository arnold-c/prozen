# Prozen

Fast, keystroke-level (~10–30 ms) live prose previewer for Quarto HTML documents — with **zero code-engine execution** (Julia, R, Python, OJS) while editing prose, while preserving 100% of Quarto's rendered HTML, interactive plots/widgets, themes, cross-references, citations, and KaTeX math.

## How It Works ("Pass 1 + Hydrated Live DOM")

1. **Pass 1 (Initial Render / On-Demand Re-sync):** `prozen` expands `{{< include >}}` directives into a temporary shadow `.qmd`, wraps prose regions, visible executable cells, and inline code expressions with lightweight markers, and runs `quarto render` (`embed-resources: false`) with a bundled Lua filter. It scrapes the rendered HTML + `.bib` files into `preview-manifest.json`.
2. **Pass 2+ (Live Interactive Editing & Preview Loop):** A local Bun HTTP + WebSocket server runs a shared **Yjs CRDT** document store across all watched `.qmd` files and serves the Pass-1 HTML with an injected browser runtime (`CodeMirror 6` + `Yjs` + `markdown-it` + KaTeX + `idiomorph`). By default, click any rendered prose block directly in the browser to edit its raw Markdown (in a **Horizontal Split** with Markdown above the live-rendered block, a **Vertical Split** side-by-side, or **MD only**, toggleable per user via the inline editor toolbar or the status pill's settings button) while executable code cells remain frozen and untouched. Edits persist automatically to disk and also merge cleanly with live external edits from Neovim, Positron/VS Code, or Zed (~5–15 ms DOM morphing **without detaching or resetting live figure/plot/table DOM nodes**).

## Requirements

- [Quarto](https://quarto.org/) on `PATH` (for Pass-1 renders and on-demand re-syncs)
- **No Node.js or Bun required** — prebuilt standalone binaries have zero runtime dependencies.

## Quick Start & Installing `prozen`

### macOS & Linux

```bash
curl -fsSL https://raw.githubusercontent.com/arnold-c/prozen/main/scripts/install.sh | sh
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/arnold-c/prozen/main/scripts/install.ps1 | iex
```

You can also download prebuilt archives directly from [GitHub Releases](https://github.com/arnold-c/prozen/releases) (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `windows-x64`).

```bash
# Run from any directory:
prozen path/to/paper.qmd
```

### CLI Options

```text
prozen <document.qmd> [options] [-- <quarto render args...>]

Options:
  -p, --port <port>          Port to bind on (default: 4343, falling back to a free port if busy)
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
```

## Editor Integrations

### Neovim (`editors/nvim/`)
Self-contained Lua plugin using built-in `vim.uv` TCP + WebSocket (no external binaries). Example `lazy.nvim` spec:

```lua
{
  "arnold-c/prozen",
  rtp = "editors/nvim",
  ft = { "quarto", "markdown" },
  opts = {
    bin = "prozen",
    debounce_ms = 50,
    cursor_debounce_ms = 150,
    scroll_sync = true,
  },
}
```

Commands: `:ProzenStart [target.qmd]`, `:ProzenSync`, `:ProzenRender`, `:ProzenScrollSync`, `:ProzenStop`, `:ProzenStatus`.

### Positron / VS Code (`editors/vscode/`)
Download the `.vsix` package from [GitHub Releases](https://github.com/arnold-c/prozen/releases) and install it via **Extensions → Install from VSIX…** (or build from source with `cd editors/vscode && bun install && bun run compile`).

Commands: `Prozen: Start Preview`, `Prozen: Re-sync Quarto`, `Prozen: Toggle Scroll Sync`, `Prozen: Stop Preview`.

### Zed & Any Other Editor
Works out of the box via the built-in OS file watcher (including atomic rename saves). Pair with Zed's `autosave: { after_delay: { milliseconds: 200 } }` for near-instant updates while typing.

## Air-Gapped Remote Collaboration (`publish` → Collaborate → `pull`)

Share a live prose-editing session with collaborators over HTTPS without a VPN, without exposing your filesystem, and without letting collaborators run Quarto or execute code. Works from the standalone `prozen` binary — **no cloned git repo required**, and **no cloud lock-in**:

```bash
# Option A: Deploy to Cloudflare Workers + R2 from the standalone binary (uses wrangler/cf)
prozen relay deploy cloudflare --host-email you@yourdomain.com

# Option B: Self-host anywhere (local disk or any S3-compatible bucket: AWS S3, Backblaze B2, Tigris, R2, MinIO)
prozen relay serve --port 8787 --data-dir ./prozen-data --token "<strong-secret>"
# Or generate a ready-to-run Docker + Caddy bundle:
prozen relay export docker --out-dir ./prozen-relay-docker --domain prozen.yourdomain.com

# Configure default relay credentials once (saved to ~/.config/prozen/relay.json, mode 0600)
prozen relay config --url https://prozen.yourdomain.com --token "<your-host-secret>"
prozen relay status

# 1. Render locally and publish Pass-1 HTML + allowlisted assets + prose
#    Defaults: viewers see `main` only (no history); commenters see `main` + `main`'s history
#    with own-only comment actions. Use flags or per-user `--grant` rules to customize:
prozen publish paper.qmd \
  --editors alice@uni.edu,bob@uni.edu \
  --commenters reviewer@uni.edu,lead-rev@uni.edu \
  --viewers reader@uni.edu \
  --grant lead-rev@uni.edu:all-branches,resolve \
  --expires 7d

# 2. Inspect or update collaborator roles, branch scopes, history & comment levels live
#    (takes effect immediately without re-rendering Quarto)
prozen access paper.qmd
prozen access paper.qmd --commenter-all-branches
prozen access paper.qmd --grant reader@uni.edu:history

# 3. Re-render computations/plots locally and refresh Pass-1 HTML for all branches
#    while preserving collaborator prose edits, comments, and access permissions
prozen update paper.qmd --render -m "Updated model figures"

#    If remote branch prose conflicts with or diverges from local `.qmd` fixes,
#    overwrite the target branch (`main` by default, or `--branch <name>`) with local files
#    (non-destructive: auto-checkpoints the previous remote state into History first;
#    add `--all-branches` to overwrite every active branch)
prozen update paper.qmd --overwrite --render -m "Sync local .qmd fixes"

# 4. Inspect revision tree, branches, authors, and diff stats
prozen log paper.qmd

# 5. Preview diffs and pull verified prose-only edits with 3-way merge (--jj, --git, or --all-branches)
prozen pull paper.qmd --dry-run
prozen pull paper.qmd --jj              # or --git, or --all-branches

# 6. Revoke (or later restore) remote session access
prozen revoke paper.qmd
prozen restore paper.qmd
```

**Collaborator access defaults & overrides:**
- **`host` / `editor`**: All branches, full revision history, full comment moderation (`moderate`), and prose editing/branching.
- **`commenter`**: `main` branch only + `main`'s history, and `own` comment actions (create, reply to any thread, resolve/delete own only) by default. Opt into all branches with `--commenter-all-branches`, adjust default comment level with `--commenter-level <none|own|resolve|moderate>`, or hide history with `--no-commenter-history`.
- **`viewer`**: `main` branch only, no revision history, and read-only comments by default. Opt in explicitly with `--viewer-history` and/or `--viewer-all-branches`.
- **Per-collaborator rules (`--grant <email>:<rules>`)**: Assign different branch scopes (`main-only`, `all-branches`, `branches=main+draft-1`), history visibility (`history`, `no-history`), and comment levels (`none`, `own`, `resolve`, `moderate`) per email on `prozen publish` or live via `prozen access`.

See [relay/README.md](relay/README.md) for the full Cloudflare Workers + Zero Trust Access, collaborator privilege reference, secrets management, and self-hosted Docker/S3 setup guide.

## Development & Building from Source

Requires [Bun](https://bun.sh/) ≥ 1.2:

```bash
bun install
bun run typecheck
bun test
bun run build:bin        # compiles standalone binary to dist/prozen
bun run install:bin      # compiles and links onto ~/.bun/bin/prozen
```
