# Prozen

Fast, keystroke-level (~10–30 ms) live prose previewer and air-gapped collaboration tool for Quarto HTML documents, websites, and books—with **zero code-engine execution** (Julia, R, Python, OJS) while editing prose, while preserving Quarto's rendered HTML, interactive plots/widgets, themes, cross-references, citations, and KaTeX math.

**Docs & Interactive Demo:** [prozen-docs.callumarnold.com](https://prozen-docs.callumarnold.com) ([Demo](https://prozen-docs.callumarnold.com/demo/) · [Install](https://prozen-docs.callumarnold.com/install/) · [Relay](https://prozen-docs.callumarnold.com/relay/) · [Cloudflare Setup](https://prozen-docs.callumarnold.com/relay/cloudflare/) · [CLI Reference](https://prozen-docs.callumarnold.com/cli/))

## Requirements

- [Quarto](https://quarto.org/) on `PATH` (for Pass-1 renders and on-demand re-syncs)
- **No Node.js or Bun required** — prebuilt standalone binaries have zero runtime dependencies.

## Quick Start & Install

### Homebrew (macOS & Linux)

```bash
brew install arnold-c/tap/prozen
```

Installs the standalone binary along with Bash, Zsh, and Fish shell completions. Upgrade later with `brew upgrade prozen`.

### macOS & Linux (shell installer)

```bash
curl -fsSL https://raw.githubusercontent.com/arnold-c/prozen/main/scripts/install.sh | sh
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/arnold-c/prozen/main/scripts/install.ps1 | iex
```

Prebuilt archives (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `windows-x64`) and the Positron / VS Code `.vsix` are also available on [GitHub Releases](https://github.com/arnold-c/prozen/releases).

```bash
# Start a local live-preview server for any Quarto HTML document, website, or book
prozen path/to/paper.qmd --open
prozen path/to/my-book/ --open
prozen path/to/my-site/ --open

# Inspect built-in CLI help for any command or subcommand
prozen --help
prozen help publish
prozen help relay

# Enable shell tab-completion (bash, zsh, fish, or powershell)
eval "$(prozen completion zsh)"   # or: bash | fish | powershell
```

## Key Features

- **Two-pass local editing:** Runs `quarto render` once (cached on disk), then hydrates prose blocks in the browser with CodeMirror 6, Yjs, `markdown-it`, KaTeX, and Idiomorph (~5–15 ms DOM morphing without resetting live plots or widgets). Includes cross-file autocomplete for `@citations`, `@sec-`/`@fig-`/`@tbl-`/`@eq-` cross-references, custom HTML `id=*` anchors (`](#`), footnotes (`[^`), and KaTeX equation commands/symbols (`\` inside `$...$` / `$$...$$`).
- **Quarto websites & books:** Point `prozen` (or `prozen publish` / `update` / `pull`) at any Quarto `website` or `book` directory (or any chapter `.qmd` inside it) to preview and collaborate across all pages with one shared CRDT, cross-chapter xrefs/citations, isolated `_freeze/` staging, separate **Re-sync Page** vs. **Re-sync Book/Site** controls, editor auto-follow across chapters, and branch-preserving relay routes (`/s/<id>/b/<branch>/<route>`).
- **CLI shell autocomplete:** Run `prozen completion <bash|zsh|fish|powershell>` for dynamic tab-completion of commands, nested `relay` subcommands, flags, `.qmd` files, and published session IDs.
- **Editor integrations:** Pure-Lua Neovim plugin ([`editors/nvim/`](editors/nvim/)), Positron / VS Code extension ([`editors/vscode/`](editors/vscode/)), and OS file-watcher support for Zed and other editors.
- **Air-gapped remote collaboration:** Share Pass-1 HTML, allowlisted assets, anchored comments, revision history, and branching over HTTPS via a relay you host yourself—either on Cloudflare Workers + private R2 + Zero Trust Access (`prozen relay deploy cloudflare`) or self-hosted with SQLite + local disk / S3 (`prozen relay serve` / `prozen relay export docker`). Pull verified prose-only diffs back locally into `git` or `jj` with `prozen pull`.

## Documentation

- **Documentation site:** [prozen-docs.callumarnold.com](https://prozen-docs.callumarnold.com) — walkthrough, [interactive browser demo](https://prozen-docs.callumarnold.com/demo/), [install & editor plugins](https://prozen-docs.callumarnold.com/install/), [remote relay & Cloudflare setup](https://prozen-docs.callumarnold.com/relay/), and [full CLI reference](https://prozen-docs.callumarnold.com/cli/).
- **Terminal reference:** Run `prozen --help` or `prozen help [command...]` (bundled inside the binary).

## Development & Building from Source

Requires [Bun](https://bun.sh/) ≥ 1.2:

```bash
bun install
bun run typecheck
bun test
bun run build:bin        # compiles standalone binary to dist/prozen
bun run install:bin      # compiles and symlinks ~/.bun/bin/prozen
```
