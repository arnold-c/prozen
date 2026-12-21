export interface CliOption {
  /** Primary flag(s) and aliases, e.g. `-p, --port` */
  flags: string;
  /** Optional value placeholder, e.g. `<port>` or `[path]` */
  arg?: string;
  /** Optional default value */
  defaultVal?: string;
  /** Optional corresponding environment variable(s) */
  env?: string;
  /** Clear explanation of what the flag or option does */
  description: string;
}

export interface CliOptionGroup {
  title: string;
  options: CliOption[];
}

export interface CliCommandDoc {
  /** Anchor ID on /cli/ */
  id: string;
  /** Display name, e.g. `prozen publish` */
  name: string;
  /** Short label for TOC / quick nav */
  shortLabel: string;
  /** Category for grouping */
  category: "preview" | "collab" | "relay";
  /** Optional command aliases, e.g. [`prozen list`] */
  aliases?: string[];
  /** One-sentence summary */
  summary: string;
  /** Usage signatures */
  usage: string[];
  /** Behavioral notes / caveats */
  notes?: string[];
  /** Option groups specific to this command */
  optionGroups: CliOptionGroup[];
  /** Shared option groups also accepted by this command */
  sharedGroups?: Array<"pass1" | "relayConn">;
  /** Optional table of sub-items (e.g. backends for `relay secrets`) */
  subItems?: {
    heading: string;
    keyLabel: string;
    items: Array<{ name: string; aliases?: string; description: string }>;
  };
  /** Copyable examples */
  examples: string;
}

export interface EnvVarDoc {
  name: string;
  scope: string;
  defaultVal?: string;
  description: string;
}

export const SHARED_PASS1_OPTIONS: CliOption[] = [
  {
    flags: "--render",
    description: "Force a fresh Pass-1 shadow render, bypassing the persistent on-disk cache.",
  },
  {
    flags: "--full-render",
    description: "Run a full `quarto render` (or `--render-cmd`) before Pass-1 launch or upload.",
  },
  {
    flags: "--render-cmd",
    arg: "<cmd>",
    description: "Custom shell command executed for `--full-render` (and the browser UI Render button).",
  },
  {
    flags: "--reuse-html",
    arg: "[path]",
    defaultVal: "<doc>.html",
    description:
      "Attach to or upload an existing rendered HTML file instead of running Pass 1. If `[path]` is omitted, looks for `<document>.html` beside `<document.qmd>`.",
  },
  {
    flags: "--reuse-site",
    arg: "<dir>",
    description:
      "Reuse an already-rendered Quarto website or book output directory (e.g. `_site` or `_book`) instead of running Pass 1.",
  },
  {
    flags: "--project",
    description: "Force multi-page Quarto website/book project mode.",
  },
  {
    flags: "--single",
    description: "Force single-document mode even when targeting a `.qmd` inside a Quarto website or book project.",
  },
  {
    flags: "--no-cache",
    description: "Disable persistent on-disk Pass-1 caching for this invocation.",
  },
  {
    flags: "--cache-loc",
    arg: "<tmp|adjacent>",
    defaultVal: "tmp",
    description:
      "Where to keep Pass-1 rendered `_files/` output: `tmp` (system temp/cache directory) or `adjacent` (next to the `.qmd` file).",
  },
  {
    flags: "--quarto-bin",
    arg: "<path>",
    defaultVal: "quarto",
    description: "Path to the `quarto` executable.",
  },
  {
    flags: "--quarto-args",
    arg: "<args>",
    description: "Extra space-separated arguments forwarded to `quarto render`.",
  },
  {
    flags: "--",
    arg: "<args...>",
    description:
      "Stop parsing `prozen` flags and pass all remaining arguments verbatim to `quarto render`.",
  },
];

export const SHARED_RELAY_CONNECTION_OPTIONS: CliOption[] = [
  {
    flags: "--relay, --url",
    arg: "<url>",
    env: "PROZEN_RELAY_URL",
    description: "Override the relay base URL (defaults to saved `~/.config/prozen/relay.json`).",
  },
  {
    flags: "--token",
    arg: "<secret>",
    env: "PROZEN_RELAY_TOKEN",
    description: "Override the host admin secret (`PROZEN_HOST_SECRET`).",
  },
  {
    flags: "-H, --header",
    arg: "<Name: val>",
    description: "Attach an extra HTTP header on host admin requests (repeatable).",
  },
  {
    flags: "--cf-client-id",
    arg: "<id>",
    env: "CF_ACCESS_CLIENT_ID",
    description: "Cloudflare Access Service Token Client ID sent as `CF-Access-Client-Id`.",
  },
  {
    flags: "--cf-client-secret",
    arg: "<sec>",
    env: "CF_ACCESS_CLIENT_SECRET",
    description: "Cloudflare Access Service Token Client Secret sent as `CF-Access-Client-Secret`.",
  },
];

export const GRANT_RULES: Array<{ category: string; tokens: string; effect: string }> = [
  {
    category: "Role (optional)",
    tokens: "editor, commenter, viewer",
    effect:
      "Assigns or moves the email into that role automatically without needing to repeat it in `--editors`, `--commenters`, or `--viewers`.",
  },
  {
    category: "Branch scope",
    tokens: "main-only, all-branches, branches=main, branches=all, branches=<b1+b2>",
    effect:
      "Controls which branches the collaborator can view, open, and receive live presence/history for. Separate multiple named branches with `+`.",
  },
  {
    category: "Revision history",
    tokens: "history, no-history, history=true|false",
    effect: "Shows or hides the History drawer, `/__prozen/history`, and revision diffs.",
  },
  {
    category: "Comment level",
    tokens: "none, no-comments, own, resolve, moderate, comments=<level>",
    effect:
      "Sets comment privileges: `none` (read-only), `own` (create/reply, resolve or delete own), `resolve` (resolve/reopen any), `moderate` (resolve or delete any). Ignored for `viewer`.",
  },
];

export const CLI_COMMANDS: CliCommandDoc[] = [
  // =========================================================================
  // LOCAL PREVIEW & HELP
  // =========================================================================
  {
    id: "preview",
    name: "prozen <document.qmd|project-dir>",
    shortLabel: "prozen <doc|dir>",
    category: "preview",
    summary:
      "Start the local Pass-1 + live Yjs CRDT prose preview server for a Quarto HTML document, website, or book.",
    usage: ["prozen <document.qmd|project-dir> [options] [-- <quarto render args...>]"],
    notes: [
      "Pass a single `.qmd`, a Quarto website/book project directory, or `_quarto.yml`. Opening a chapter `.qmd` inside a `website` or `book` automatically enables project mode and opens at that chapter's route (use `--single` to override).",
      "Reuses the persistent Pass-1 cache when available and automatically queues any `.qmd` edits saved since the cached render.",
      "In multi-page projects, the status pill provides separate **Re-sync Page** (fast incremental single-page render) and **Re-sync Book/Site** (full project rebuild) buttons, watches `_quarto.yml`, and isolates `_freeze/` and `.quarto/` in an ephemeral staging copy.",
      "Edits made in the browser CodeMirror 6 editor write back to disk and merge live with external editors (Neovim, Positron/VS Code, Zed).",
      "Built-in browser autocomplete suggests `@` citations & cross-references (`sec-`, `fig-`, `tbl-`, `eq-`) across includes and book chapters, `](#` custom HTML `id=*` anchors & fragment targets, `[^` footnotes, and `\\` KaTeX equation commands/symbols inside `$...$` / `$$...$$`.",
      "If default port 4343 is busy and `--port` was not passed explicitly, Prozen automatically binds a free port.",
    ],
    optionGroups: [
      {
        title: "Server & Browser Options",
        options: [
          {
            flags: "-p, --port",
            arg: "<port>",
            defaultVal: "4343",
            description: "Port to bind the local HTTP/WebSocket server on (auto-picks a free port if busy unless set explicitly).",
          },
          {
            flags: "--host",
            arg: "<host>",
            defaultVal: "127.0.0.1",
            description: "Network interface address to bind on.",
          },
          {
            flags: "-o, --open",
            description: "Automatically open the preview URL in your default browser on startup.",
          },
          {
            flags: "--no-browser",
            defaultVal: "default",
            description: "Do not open a browser tab automatically on startup.",
          },
          {
            flags: "--no-edit, --read-only",
            description: "Disable in-browser prose editing (preview-only mode for external editors).",
          },
          {
            flags: "-v, --version",
            description: "Print the installed `prozen` version and exit.",
          },
          {
            flags: "-h, --help",
            description: "Show top-level CLI help and exit.",
          },
        ],
      },
    ],
    sharedGroups: ["pass1"],
    examples: `prozen paper.qmd -o
prozen my-book/ -o
prozen my-book/chapters/02-methods.qmd -o
prozen my-site/ --reuse-site my-site/_site
prozen paper.qmd --port 4500 --no-edit
prozen paper.qmd --render --cache-loc adjacent
prozen paper.qmd --full-render --render-cmd "quarto render paper.qmd"
prozen paper.qmd --reuse-html
prozen paper.qmd -- -P alpha:0.05`,
  },
  {
    id: "help",
    name: "prozen help",
    shortLabel: "help",
    category: "preview",
    summary: "Display color-coded help for any top-level command or nested `relay` subcommand.",
    usage: [
      "prozen help [command...]",
      "prozen <command> --help",
      "prozen relay <subcommand> [provider] --help",
    ],
    notes: [
      "ANSI color output is enabled automatically on TTYs and respects the `NO_COLOR` and `FORCE_COLOR` environment variables.",
    ],
    optionGroups: [
      {
        title: "Topics & Flags",
        options: [
          {
            flags: "[command...]",
            description:
              "Optional command path, e.g. `publish`, `access`, `completion`, `relay`, `relay deploy`, `relay secrets`, `relay export cloudflare`, or `relay export docker`.",
          },
          {
            flags: "-h, --help",
            description: "Available on every command and subcommand to print its dedicated help page.",
          },
        ],
      },
    ],
    examples: `prozen --help
prozen help publish
prozen help completion
prozen help relay secrets
prozen relay export docker --help`,
  },
  {
    id: "completion",
    name: "prozen completion",
    shortLabel: "completion",
    category: "preview",
    aliases: ["prozen completions"],
    summary:
      "Generate a dynamic shell completion script for Bash, Zsh, Fish, or PowerShell.",
    usage: ["prozen completion <bash|zsh|fish|powershell>"],
    notes: [
      "Generated scripts invoke `prozen __complete` dynamically so subcommands, nested `relay` actions, flags, enum values, `.qmd`/`.html` paths, and published session IDs from `~/.config/prozen/published.json` always stay up to date.",
      "Never triggers network requests or external secret-injector wrappers (`pass-cli`, `age`, `op`) during tab-completion.",
      "After `--`, stops suggesting `prozen` flags and falls back to file completion for `quarto render` passthrough arguments.",
    ],
    subItems: {
      heading: "Supported Shells",
      keyLabel: "Shell",
      items: [
        { name: "bash", description: "Generates a Bash `complete` function (`eval \"$(prozen completion bash)\"`)." },
        { name: "zsh", description: "Generates a Zsh `#compdef prozen` script with descriptions (works via `eval` or `$fpath/_prozen`)." },
        { name: "fish", description: "Generates a Fish `complete -c prozen` script with descriptions and suffix filtering." },
        { name: "powershell", description: "Generates a native `Register-ArgumentCompleter` script for PowerShell." },
      ],
    },
    optionGroups: [],
    examples: `# Bash (add to ~/.bashrc)
eval "$(prozen completion bash)"

# Zsh (add to ~/.zshrc)
eval "$(prozen completion zsh)"

# Fish
prozen completion fish > ~/.config/fish/completions/prozen.fish

# PowerShell (add to $PROFILE)
prozen completion powershell | Out-String | Invoke-Expression`,
  },

  // =========================================================================
  // REMOTE COLLABORATION COMMANDS
  // =========================================================================
  {
    id: "publish",
    name: "prozen publish",
    shortLabel: "publish",
    category: "collab",
    summary:
      "Render locally and create a new air-gapped Prozen Relay session with Pass-1 HTML, allowlisted assets, `.qmd` prose, and collaborator access policy.",
    usage: ["prozen publish <document.qmd|project-dir> [options] [-- <quarto render args...>]"],
    notes: [
      "Supports single `.qmd` documents as well as whole Quarto `website` and `book` project directories (deduplicating shared `site_libs/`, bundling `search.json`, and preserving `/b/<branch>/<route>` navigation).",
      "Creates a new remote session. To refresh Pass-1 HTML/computations on an existing session, use `prozen update` instead.",
      "If an active session already exists for `<document.qmd>`, pass `--new` (or an explicit `--session <id>`) to create a separate isolated session.",
      "Role defaults: `host` and `editor` get all branches, full history, and `moderate` comments; `commenter` gets `main` + `main`'s history and `own` comments; `viewer` gets `main` only, no history, and read-only comments.",
    ],
    optionGroups: [
      {
        title: "Session Identity & Metadata",
        options: [
          {
            flags: "--session",
            arg: "<id>",
            description: "Explicitly name the new remote session ID (auto-generated from filename if omitted).",
          },
          {
            flags: "--new",
            description: "Create a brand-new isolated session even if an active session already exists for this file.",
          },
          {
            flags: "--title",
            arg: "<text>",
            description: "Custom display title shown in the browser UI and `prozen ls`.",
          },
          {
            flags: "-m, --message",
            arg: "<msg>",
            description: "Initial revision message recorded in the session's revision history.",
          },
          {
            flags: "--expires",
            arg: "<ttl|ISO|never>",
            description:
              "Session expiration duration (e.g. `7d`, `24h`, `30m`), ISO-8601 timestamp, or `never` / `none`.",
          },
        ],
      },
      {
        title: "Collaborator Roles & Access Policy",
        options: [
          {
            flags: "--host-email",
            arg: "<email>",
            env: "PROZEN_HOST_EMAIL",
            description: "Host email granted the `host` role via Cloudflare Access / OIDC / proxy auth.",
          },
          {
            flags: "--editors, --editor",
            arg: "<emails>",
            description: "Comma-separated collaborator emails with prose edit, branch, history, and comment moderation access (repeatable).",
          },
          {
            flags: "--commenters, --commenter",
            arg: "<emails>",
            description: "Comma-separated collaborator emails with comment access (default: `main` + `main` history, `own` comments; repeatable).",
          },
          {
            flags: "--viewers, --viewer",
            arg: "<emails>",
            description: "Comma-separated collaborator emails with read-only access (default: `main` only, no history; repeatable).",
          },
          {
            flags: "--commenter-all-branches",
            description: "Allow commenters to view and switch across all branches (default: `main` only).",
          },
          {
            flags: "--no-commenter-all-branches",
            defaultVal: "default",
            description: "Restrict commenters to the `main` branch only.",
          },
          {
            flags: "--commenter-branches",
            arg: "<scope>",
            defaultVal: "main",
            description: "Commenter branch scope: `main`, `all`, or comma/plus-separated branch IDs.",
          },
          {
            flags: "--commenter-history",
            defaultVal: "default",
            description: "Allow commenters to inspect revision history on permitted branches.",
          },
          {
            flags: "--no-commenter-history",
            description: "Hide revision history from commenters.",
          },
          {
            flags: "--commenter-level",
            arg: "<lvl>",
            defaultVal: "own",
            description: "Default commenter action level: `none`, `own`, `resolve`, or `moderate`.",
          },
          {
            flags: "--viewer-history",
            description: "Opt viewers into inspecting revision history on permitted branches.",
          },
          {
            flags: "--no-viewer-history",
            defaultVal: "default",
            description: "Hide revision history from viewers.",
          },
          {
            flags: "--viewer-all-branches",
            description: "Opt viewers into viewing all branches.",
          },
          {
            flags: "--no-viewer-all-branches",
            defaultVal: "default",
            description: "Restrict viewers to the `main` branch only.",
          },
          {
            flags: "--viewer-branches",
            arg: "<scope>",
            defaultVal: "main",
            description: "Viewer branch scope: `main`, `all`, or comma/plus-separated branch IDs.",
          },
          {
            flags: "--grant",
            arg: "<email:rules>",
            description:
              "Per-collaborator permission overrides (repeatable). See the `--grant` rule syntax table below.",
          },
        ],
      },
      {
        title: "Capability Tokens",
        options: [
          {
            flags: "--with-tokens",
            description: "Generate random capability invite tokens (`?token=...`) and print role-scoped share URLs.",
          },
          {
            flags: "--require-token",
            description: "Require both OAuth/Zero Trust login AND a valid capability token.",
          },
          {
            flags: "--no-require-token",
            defaultVal: "default",
            description: "Do not require an invite token when OAuth/Zero Trust login is active.",
          },
          {
            flags: "--edit-token",
            arg: "<tok>",
            description: "Supply an explicit editor capability token.",
          },
          {
            flags: "--comment-token",
            arg: "<tok>",
            description: "Supply an explicit commenter capability token.",
          },
          {
            flags: "--view-token",
            arg: "<tok>",
            description: "Supply an explicit viewer capability token.",
          },
        ],
      },
    ],
    sharedGroups: ["pass1", "relayConn"],
    examples: `prozen publish paper.qmd \\
  --editors alice@uni.edu,bob@uni.edu \\
  --commenters reviewer@uni.edu \\
  --viewers reader@uni.edu \\
  --expires 7d

# Per-collaborator overrides via --grant:
prozen publish paper.qmd \\
  --commenters bob@uni.edu,carol@uni.edu \\
  --grant bob@uni.edu:all-branches,resolve \\
  --grant dave@uni.edu:viewer,history

# Publish an entire Quarto book or website project:
prozen publish my-book/ --editors alice@uni.edu --with-tokens

# Create a second isolated session for the same paper:
prozen publish paper.qmd --new --session paper-external --editors ext@lab.org`,
  },
  {
    id: "update",
    name: "prozen update",
    shortLabel: "update",
    category: "collab",
    summary:
      "Refresh Pass-1 HTML, assets, and computations on an existing session while preserving collaborator prose, comments, and access permissions.",
    usage: ["prozen update <document.qmd|project-dir|sessionId> [options] [-- <quarto render args...>]"],
    notes: [
      "Performs a 3-way merge of non-conflicting host `.qmd` changes while preserving remote collaborator prose and reporting any merge conflicts.",
      "Passing `--overwrite` syncs local `.qmd` files onto the target branch (`main` by default, or `--branch <name>`). It is non-destructive: prior remote edits are auto-checkpointed into revision history first.",
      "Collaborator access flags are not accepted by `prozen update` — use `prozen access` to change permissions live without re-rendering.",
    ],
    optionGroups: [
      {
        title: "Update & Branch Options",
        options: [
          {
            flags: "--session",
            arg: "<id>",
            description: "Target a specific remote session ID (required when a file has multiple active sessions).",
          },
          {
            flags: "--overwrite",
            description:
              "Overwrite target branch prose with local `.qmd` files (auto-checkpoints previous remote state into history first).",
          },
          {
            flags: "-b, --branch",
            arg: "<name>",
            defaultVal: "main (for --overwrite)",
            description: "Target a single remote branch.",
          },
          {
            flags: "--all-branches",
            defaultVal: "default (HTML refresh)",
            description:
              "Refresh Pass-1 HTML across all active branches (default). When combined with `--overwrite`, overwrites prose on every active branch.",
          },
          {
            flags: "--no-all-branches",
            description: "Refresh only the target branch instead of all active branches.",
          },
          {
            flags: "-m, --message",
            arg: "<msg>",
            description: "Revision message recorded in history for this update.",
          },
          {
            flags: "--title",
            arg: "<text>",
            description: "Update the display title of the remote session.",
          },
        ],
      },
    ],
    sharedGroups: ["pass1", "relayConn"],
    examples: `prozen update paper.qmd --render -m "Updated model figures"
prozen update paper-0cfb551b --reuse-html
prozen update paper.qmd --overwrite --render -m "Sync resolved local .qmd edits"
prozen update paper.qmd --branch alt-draft --no-all-branches`,
  },
  {
    id: "ls",
    name: "prozen ls",
    shortLabel: "ls",
    category: "collab",
    aliases: ["prozen list"],
    summary:
      "List published Prozen sessions (merges local `~/.config/prozen/published.json` and the remote relay index).",
    usage: ["prozen ls [document.qmd|sessionId] [options]"],
    notes: [
      "Pass an optional filename or session ID to filter the list.",
      "Use the returned session IDs with `update`, `pull`, `log`, `access`, `revoke`, or `restore` whenever multiple sessions exist for the same `.qmd` file.",
    ],
    optionGroups: [
      {
        title: "Listing Options",
        options: [
          {
            flags: "--json",
            description: "Output a machine-readable JSON array of session records.",
          },
          {
            flags: "--local",
            description: "Show only local `~/.config/prozen/published.json` entries without querying the remote relay.",
          },
        ],
      },
    ],
    sharedGroups: ["relayConn"],
    examples: `prozen ls
prozen ls paper.qmd
prozen ls --local --json`,
  },
  {
    id: "pull",
    name: "prozen pull",
    shortLabel: "pull",
    category: "collab",
    summary:
      "Download remote edits, locally verify the prose-only security invariant, and 3-way merge into your local `.qmd` files (or VCS branches).",
    usage: ["prozen pull <document.qmd|project-dir|sessionId> [options]"],
    notes: [
      "Works even after `prozen revoke` because revision history remains preserved on the relay.",
      "Before writing any file, Prozen locally verifies that only allowlisted `.qmd` files changed and that no code cells, YAML frontmatter, or shortcodes were modified.",
      "`--all-branches` cannot be combined with `--branch` or `--rev`; `--jj` and `--git` are mutually exclusive.",
    ],
    optionGroups: [
      {
        title: "Branch & VCS Integration",
        options: [
          {
            flags: "-b, --branch",
            arg: "<name>",
            defaultVal: "main",
            description: "Pull edits from a specific remote branch.",
          },
          {
            flags: "-r, --rev",
            arg: "<revId>",
            description: "Pull a specific historical revision snapshot (find IDs via `prozen log`).",
          },
          {
            flags: "--all-branches",
            description:
              "Pull every remote branch into its own `jj` bookmark or `git` branch (auto-detects VCS and restores your working copy).",
          },
          {
            flags: "--no-all-branches",
            defaultVal: "default",
            description: "Pull only a single branch (explicit default).",
          },
          {
            flags: "--branch-prefix",
            arg: "<pfx>",
            defaultVal: "prozen/",
            description: "Prefix used for local VCS branch/bookmark names when using `--all-branches`.",
          },
          {
            flags: "--jj",
            description:
              "Single branch: create a fresh Jujutsu (`jj`) change before writing edits. With `--all-branches`: force `jj` bookmarks.",
          },
          {
            flags: "--git",
            description:
              "Single branch: create a dedicated Git commit with the pulled edits (requires clean index). With `--all-branches`: force `git` branches.",
          },
        ],
      },
      {
        title: "Safety & Preview",
        options: [
          {
            flags: "--dry-run",
            description: "Print unified diffs, stats, and open comments without modifying local files or VCS.",
          },
          {
            flags: "--allow-unsafe",
            description:
              "Bypass local prose-only and file-allowlist verification checks (use only for manual inspection with `--dry-run`).",
          },
        ],
      },
    ],
    sharedGroups: ["relayConn"],
    examples: `prozen pull paper.qmd --dry-run
prozen pull paper.qmd --jj
prozen pull paper.qmd --git
prozen pull paper.qmd --all-branches --branch-prefix review/
prozen pull paper-0cfb551b --branch alt-draft --dry-run
prozen pull paper.qmd --rev rev_a1b2c3d4 --dry-run`,
  },
  {
    id: "log",
    name: "prozen log",
    shortLabel: "log",
    category: "collab",
    summary: "Display the remote revision DAG, active branches, verified authors, and diff statistics.",
    usage: ["prozen log <document.qmd|sessionId> [options]"],
    optionGroups: [
      {
        title: "Output Options",
        options: [
          {
            flags: "--json",
            description: "Output the raw revision tree payload as JSON instead of an ASCII DAG.",
          },
        ],
      },
    ],
    sharedGroups: ["relayConn"],
    examples: `prozen log paper.qmd
prozen log paper-0cfb551b --json`,
  },
  {
    id: "access",
    name: "prozen access",
    shortLabel: "access",
    category: "collab",
    summary:
      "Inspect or update collaborator roles, branch scopes, revision history access, and comment privileges live without re-rendering Quarto.",
    usage: ["prozen access <document.qmd|sessionId> [options]"],
    notes: [
      "Run with no modification flags to print the current live access policy from the relay.",
      "Changes take effect immediately; connected tabs whose permissions changed automatically reconnect while unaffected collaborators keep typing uninterrupted.",
      "Passing `--grant` merges into an existing override for that email; use `--reset-grant <emails|all>` to revert to role defaults.",
    ],
    optionGroups: [
      {
        title: "Role Lists",
        options: [
          {
            flags: "--add-editor, --add-editors",
            arg: "<emails>",
            description: "Add or promote comma-separated email(s) to `editor` (repeatable).",
          },
          {
            flags: "--add-commenter, --add-commenters",
            arg: "<emails>",
            description: "Add or assign comma-separated email(s) to `commenter` (repeatable).",
          },
          {
            flags: "--add-viewer, --add-viewers",
            arg: "<emails>",
            description: "Add or assign comma-separated email(s) to `viewer` (repeatable).",
          },
          {
            flags: "--remove, --remove-collaborator",
            arg: "<emails>",
            description: "Remove collaborator email(s) from all roles and clear any per-user overrides (repeatable).",
          },
          {
            flags: "--editors, --editor",
            arg: "<emails>",
            description: "Replace the entire editor allowlist.",
          },
          {
            flags: "--commenters, --commenter",
            arg: "<emails>",
            description: "Replace the entire commenter allowlist.",
          },
          {
            flags: "--viewers, --viewer",
            arg: "<emails>",
            description: "Replace the entire viewer allowlist.",
          },
          {
            flags: "--host-email",
            arg: "<email>",
            description: "Update the session host email.",
          },
        ],
      },
      {
        title: "Viewing, Comment & Policy Privileges",
        options: [
          {
            flags: "--commenter-all-branches",
            description: "Allow commenters to view and switch across all branches.",
          },
          {
            flags: "--no-commenter-all-branches",
            description: "Restrict commenters back to `main` branch only.",
          },
          {
            flags: "--commenter-branches",
            arg: "<scope>",
            description: "Set commenter branch scope: `main`, `all`, or comma/plus-separated branch IDs.",
          },
          {
            flags: "--commenter-history",
            description: "Allow commenters to inspect revision history (default).",
          },
          {
            flags: "--no-commenter-history",
            description: "Hide revision history from commenters.",
          },
          {
            flags: "--commenter-level",
            arg: "<lvl>",
            description: "Default commenter action level: `none`, `own`, `resolve`, or `moderate`.",
          },
          {
            flags: "--viewer-history",
            description: "Opt viewers into viewing revision history.",
          },
          {
            flags: "--no-viewer-history",
            description: "Hide revision history from viewers (default).",
          },
          {
            flags: "--viewer-all-branches",
            description: "Opt viewers into viewing all branches.",
          },
          {
            flags: "--no-viewer-all-branches",
            description: "Restrict viewers back to `main` branch only (default).",
          },
          {
            flags: "--viewer-branches",
            arg: "<scope>",
            description: "Set viewer branch scope: `main`, `all`, or comma/plus-separated branch IDs.",
          },
          {
            flags: "--grant",
            arg: "<email:rules>",
            description:
              "Set or merge per-collaborator rules (repeatable). See `--grant` syntax table below.",
          },
          {
            flags: "--reset-grant",
            arg: "<emails|all>",
            description: "Clear per-collaborator override(s) back to role defaults (or pass `all`).",
          },
          {
            flags: "--expires",
            arg: "<ttl|ISO|never>",
            description: "Set, extend, or remove (`never` / `none`) session expiration.",
          },
          {
            flags: "--require-token",
            description: "Require both OAuth/Access login AND an invite capability token.",
          },
          {
            flags: "--no-require-token",
            description: "Allow OAuth/Access login without requiring an invite token.",
          },
          {
            flags: "--json",
            description: "Output raw JSON access policy.",
          },
        ],
      },
    ],
    sharedGroups: ["relayConn"],
    examples: `prozen access paper.qmd
prozen access paper.qmd --add-editor carol@uni.edu
prozen access paper.qmd --commenter-all-branches --commenter-level resolve
prozen access paper.qmd --grant bob@uni.edu:branches=main+draft-1,resolve
prozen access paper.qmd --reset-grant bob@uni.edu
prozen access paper.qmd --expires 14d --json`,
  },
  {
    id: "revoke",
    name: "prozen revoke",
    shortLabel: "revoke",
    category: "collab",
    summary: "Immediately disable collaborator access on a shared session (returns `410 Gone`).",
    usage: ["prozen revoke <document.qmd|sessionId> [options]"],
    notes: [
      "Disconnects active collaborators immediately and blocks all session and asset URLs.",
      "Revision history, branches, comments, and tokens remain intact on the relay so you can still run `prozen log`, `prozen pull`, or `prozen restore`.",
    ],
    optionGroups: [],
    sharedGroups: ["relayConn"],
    examples: `prozen revoke paper.qmd
prozen revoke paper-0cfb551b`,
  },
  {
    id: "restore",
    name: "prozen restore",
    shortLabel: "restore",
    category: "collab",
    summary: "Re-enable collaborator access on a previously revoked session.",
    usage: ["prozen restore <document.qmd|sessionId> [options]"],
    notes: [
      "Restores web access with all branches, revision history, comments, and capability tokens preserved.",
    ],
    optionGroups: [
      {
        title: "Restore Options",
        options: [
          {
            flags: "--expires",
            arg: "<ttl|ISO|never>",
            description: "Optionally set, extend (e.g. `7d`, `24h`), or clear (`never` / `none`) session expiration.",
          },
        ],
      },
    ],
    sharedGroups: ["relayConn"],
    examples: `prozen restore paper.qmd
prozen restore paper-0cfb551b --expires 7d`,
  },

  // =========================================================================
  // RELAY ADMINISTRATION COMMANDS
  // =========================================================================
  {
    id: "relay-config",
    name: "prozen relay config",
    shortLabel: "relay config",
    category: "relay",
    summary:
      "Inspect, save, or clear your default relay connection profile (`~/.config/prozen/relay.json`, mode `0600`).",
    usage: ["prozen relay config [options]"],
    notes: [
      "Run with no flags to print the current saved profile (secrets are masked).",
      "Resolution precedence: explicit CLI flags > environment variables > configured secrets backend (`.env` / `age` / `pass-cli`) > `~/.config/prozen/relay.json`.",
    ],
    optionGroups: [
      {
        title: "Profile Options",
        options: [
          {
            flags: "--url, --relay",
            arg: "<url>",
            description: "Save the default relay base URL.",
          },
          {
            flags: "--token",
            arg: "<secret>",
            description: "Save the host admin secret (`PROZEN_HOST_SECRET`).",
          },
          {
            flags: "--generate-token",
            description: "Generate and save a fresh random 64-character hex host secret.",
          },
          {
            flags: "--host-email",
            arg: "<email>",
            description: "Save default host email for browser login and edit attribution.",
          },
          {
            flags: "--provider",
            arg: "<name>",
            description: "Save an optional provider label (e.g. `cloudflare`, `self-hosted`).",
          },
          {
            flags: "-H, --header",
            arg: "<Name: val>",
            description: "Add or merge a custom HTTP auth header (repeatable).",
          },
          {
            flags: "--replace-headers",
            description: "Replace all saved custom headers instead of merging with existing ones.",
          },
          {
            flags: "--cf-client-id",
            arg: "<id>",
            description: "Save the Cloudflare Access Service Token Client ID header.",
          },
          {
            flags: "--cf-client-secret",
            arg: "<sec>",
            description: "Save the Cloudflare Access Service Token Client Secret header.",
          },
          {
            flags: "--clear",
            description: "Delete `~/.config/prozen/relay.json`.",
          },
        ],
      },
    ],
    examples: `prozen relay config
prozen relay config --url https://prozen.yourdomain.com --generate-token --host-email you@uni.edu
prozen relay config --cf-client-id <id> --cf-client-secret <secret>
prozen relay config --clear`,
  },
  {
    id: "relay-secrets",
    name: "prozen relay secrets",
    shortLabel: "relay secrets",
    category: "relay",
    summary:
      "Configure (`init`) or migrate (`migrate`) local relay secrets to `.env`, `age` encryption, Proton Pass (`pass-cli`), 1Password (`exec`), or environment variables.",
    usage: [
      "prozen relay secrets [status]",
      "prozen relay secrets <init|migrate> <env-file|age|pass-cli|exec|env|json> [options]",
    ],
    notes: [
      "Use `init` before your initial deploy so `prozen relay deploy` writes directly to the chosen backend, or `migrate` afterwards to move secrets out of plaintext `relay.json`.",
      "When migrating to an external vault (`pass-cli`, `exec`, `env`), Prozen does not scrub plaintext secrets until you re-run with `--yes`.",
      "In `exec` / `pass-cli` mode, Prozen automatically wraps relay commands through your configured injector (skipped automatically when `PROZEN_RELAY_TOKEN` is already set in the shell environment).",
      "Proton Pass (`pass-cli`) performance tip: name-based `pass://<vault>/<item>` URIs download and decrypt the entire vault on every command (often 10–30s on large vaults). Pass the vault's Share ID and item's Item ID to `--vault` and `--item` (from `pass-cli vault list --output json` and `pass-cli item list --share-id <SHARE_ID> --output json`) for direct single-item lookups, move the item into a small dedicated vault, or run `pass-cli run --env-file ~/.config/prozen/secrets.env -- $SHELL` once per terminal session.",
    ],
    subItems: {
      heading: "Supported Secret Backends",
      keyLabel: "Backend",
      items: [
        {
          name: "env-file",
          aliases: "dotenv",
          description: "Store secrets in `~/.config/prozen/.env` (mode `0600`), keeping `relay.json` secret-free.",
        },
        {
          name: "age",
          description: "Encrypt secrets with `age` into `~/.config/prozen/secrets.env.age` (decrypted in memory only).",
        },
        {
          name: "pass-cli",
          description: "Write a `pass://` reference template (`secrets.env`) and auto-inject via Proton Pass `pass-cli run`.",
        },
        {
          name: "exec",
          description: "Auto-inject via any secret-manager wrapper command (e.g. `op run --env-file ... --`, Doppler, Infisical).",
        },
        {
          name: "env",
          description: "Never store secrets on disk; read strictly from environment variables.",
        },
        {
          name: "json",
          description: "Store secrets inside `~/.config/prozen/relay.json` (mode `0600`, default).",
        },
      ],
    },
    optionGroups: [
      {
        title: "Secret Backend Options",
        options: [
          {
            flags: "--file, --env-file, -o",
            arg: "<path>",
            description: "Custom file path for `.env`, `secrets.env.age`, or `pass://` template.",
          },
          {
            flags: "-r, --recipient, --age-recipient",
            arg: "<key|file>",
            description: "`age` public key (`age1...`) or recipients file path (repeatable).",
          },
          {
            flags: "-i, --identity, --age-identity",
            arg: "<keyfile>",
            description: "`age` private key identity file used for in-memory decryption (`age -d -i`).",
          },
          {
            flags: "-p, --passphrase",
            description: "Encrypt/decrypt the `age` file with an interactive passphrase instead of recipients.",
          },
          {
            flags: "--vault",
            arg: "<name|share-id>",
            defaultVal: "Personal",
            description:
              "Proton Pass vault name or Share ID written into the `pass-cli` template (Share ID avoids full-vault scans on large vaults).",
          },
          {
            flags: "--item",
            arg: "<name|item-id>",
            defaultVal: "Prozen Relay",
            description:
              "Proton Pass item title or Item ID written into the `pass-cli` template (Item ID avoids full-vault scans on large vaults).",
          },
          {
            flags: "--cmd, --command",
            arg: "<cmd>",
            description: "Custom wrapper command prefix for `exec` mode (e.g. `op run --env-file ~/.config/prozen/secrets.env --`).",
          },
          {
            flags: "--show-secrets",
            description: "Print unmasked current secret values once during migration so you can copy them into your vault.",
          },
          {
            flags: "-y, --yes, --scrub",
            description: "Confirm scrubbing plaintext secrets from `relay.json` after saving to an external vault.",
          },
        ],
      },
    ],
    examples: `prozen relay secrets status
prozen relay secrets migrate env-file
prozen relay secrets migrate age -r age1... -i ~/.config/age/keys.txt
prozen relay secrets migrate pass-cli --vault "Personal" --item "Prozen Relay" --show-secrets
prozen relay secrets migrate pass-cli --vault "<SHARE_ID>" --item "<ITEM_ID>" --yes
prozen relay secrets migrate exec --cmd "op run --env-file ~/.config/prozen/secrets.env --" --yes`,
  },
  {
    id: "relay-status",
    name: "prozen relay status",
    shortLabel: "relay status",
    category: "relay",
    summary: "Check connectivity, `/health` status, host token presence, and active auth headers for your relay.",
    usage: ["prozen relay status [options]"],
    optionGroups: [],
    sharedGroups: ["relayConn"],
    examples: `prozen relay status
prozen relay status --relay https://prozen.yourdomain.com`,
  },
  {
    id: "relay-serve",
    name: "prozen relay serve",
    shortLabel: "relay serve",
    category: "relay",
    summary:
      "Run a self-hosted persistent Prozen Relay server (SQLite + local disk or any S3-compatible bucket, zero Cloudflare lock-in).",
    usage: ["prozen relay serve [options]"],
    notes: [
      "Every flag can also be configured through its corresponding environment variable.",
      "Without OIDC, Cloudflare Access, or trusted proxy headers configured, the relay authenticates collaborators using per-session capability tokens (`?token=...`).",
    ],
    optionGroups: [
      {
        title: "Server & Local Storage",
        options: [
          {
            flags: "-p, --port",
            arg: "<port>",
            defaultVal: "8787",
            env: "PORT",
            description: "HTTP / WebSocket port to listen on.",
          },
          {
            flags: "--host",
            arg: "<host>",
            defaultVal: "0.0.0.0",
            env: "HOST",
            description: "Bind address.",
          },
          {
            flags: "--data-dir",
            arg: "<dir>",
            defaultVal: "./prozen-relay-data",
            env: "PROZEN_DATA_DIR",
            description: "Directory for persistent SQLite session databases and local Pass-1 assets.",
          },
          {
            flags: "--token, --host-secret",
            arg: "<secret>",
            env: "PROZEN_HOST_SECRET / PROZEN_RELAY_TOKEN",
            description: "Required host admin secret (minimum 16 characters).",
          },
          {
            flags: "--host-email",
            arg: "<email>",
            env: "PROZEN_HOST_EMAIL",
            description: "Host email automatically granted the `host` role via OIDC, Access, or Proxy auth.",
          },
        ],
      },
      {
        title: "S3-Compatible Object Storage (Optional)",
        options: [
          {
            flags: "--s3-endpoint",
            arg: "<url>",
            env: "PROZEN_S3_ENDPOINT",
            description: "S3 endpoint URL (AWS S3, Backblaze B2, Tigris, Cloudflare R2, MinIO, DO Spaces).",
          },
          {
            flags: "--s3-bucket",
            arg: "<name>",
            env: "PROZEN_S3_BUCKET",
            description: "Private S3 bucket name for content-addressed Pass-1 assets.",
          },
          {
            flags: "--s3-region",
            arg: "<region>",
            defaultVal: "us-east-1",
            env: "PROZEN_S3_REGION",
            description: "S3 SigV4 signing region.",
          },
          {
            flags: "--s3-access-key",
            arg: "<id>",
            env: "PROZEN_S3_ACCESS_KEY_ID / AWS_ACCESS_KEY_ID",
            description: "S3 Access Key ID.",
          },
          {
            flags: "--s3-secret-key",
            arg: "<sec>",
            env: "PROZEN_S3_SECRET_ACCESS_KEY / AWS_SECRET_ACCESS_KEY",
            description: "S3 Secret Access Key.",
          },
          {
            flags: "--s3-prefix",
            arg: "<prefix>",
            env: "PROZEN_S3_PREFIX",
            description: "Optional object key prefix inside the S3 bucket.",
          },
          {
            flags: "--s3-virtual-host",
            env: "PROZEN_S3_PATH_STYLE=false",
            description: "Use virtual-host-style S3 URLs instead of path-style URLs.",
          },
        ],
      },
      {
        title: "Authentication (Optional; Defaults to Capability Tokens)",
        options: [
          {
            flags: "--oidc-issuer",
            arg: "<url>",
            env: "PROZEN_OIDC_ISSUER",
            description: "OIDC JWT issuer URL (Auth0, Keycloak, Authentik, Okta).",
          },
          {
            flags: "--oidc-jwks-uri",
            arg: "<url>",
            env: "PROZEN_OIDC_JWKS_URI",
            description: "OIDC RS256 JWKS endpoint URL.",
          },
          {
            flags: "--oidc-aud",
            arg: "<aud>",
            env: "PROZEN_OIDC_AUD",
            description: "Expected OIDC JWT audience claim.",
          },
          {
            flags: "--oidc-header",
            arg: "<header>",
            env: "PROZEN_OIDC_HEADER",
            description: "Custom HTTP header carrying the OIDC JWT.",
          },
          {
            flags: "--oidc-cookie",
            arg: "<name>",
            env: "PROZEN_OIDC_COOKIE",
            description: "Optional cookie name carrying the OIDC JWT.",
          },
          {
            flags: "--cf-team-domain",
            arg: "<dom>",
            env: "CF_ACCESS_TEAM_DOMAIN",
            description: "Cloudflare Access team domain (`<team>.cloudflareaccess.com`).",
          },
          {
            flags: "--cf-aud",
            arg: "<aud>",
            env: "CF_ACCESS_AUD",
            description: "Cloudflare Access Application Audience (AUD) tag.",
          },
          {
            flags: "--trusted-email-header",
            arg: "<hdr>",
            env: "PROZEN_TRUSTED_EMAIL_HEADER",
            description: "Verified email header forwarded by a locked-down reverse proxy (e.g. `Remote-Email`).",
          },
          {
            flags: "--trusted-name-header",
            arg: "<hdr>",
            env: "PROZEN_TRUSTED_NAME_HEADER",
            description: "Optional display name header forwarded by a reverse proxy (e.g. `Remote-Name`).",
          },
        ],
      },
    ],
    examples: `prozen relay serve \\
  --port 8787 \\
  --data-dir /var/lib/prozen-relay \\
  --token "$PROZEN_HOST_SECRET" \\
  --host-email you@yourdomain.com

# With Backblaze B2 S3 storage + OIDC:
prozen relay serve \\
  --token "$PROZEN_HOST_SECRET" \\
  --s3-endpoint https://s3.us-west-004.backblazeb2.com \\
  --s3-bucket my-prozen-assets \\
  --s3-region us-west-004 \\
  --oidc-issuer https://auth.yourdomain.com \\
  --oidc-jwks-uri https://auth.yourdomain.com/.well-known/jwks.json \\
  --oidc-aud prozen-relay`,
  },
  {
    id: "relay-deploy",
    name: "prozen relay deploy",
    shortLabel: "relay deploy",
    category: "relay",
    aliases: ["prozen relay deploy cloudflare"],
    summary:
      "Deploy the embedded Prozen Relay Worker, SQLite Durable Objects, and private R2 bucket to Cloudflare directly from the standalone binary.",
    usage: ["prozen relay deploy [cloudflare] [options]"],
    notes: [
      "Saves deploy settings (custom domain, `--no-workers-dev`, Zero Trust Access tags, Service Token) into `~/.config/prozen/relay.json` so future upgrade deploys (`--skip-bucket --skip-secret`) preserve them automatically.",
    ],
    optionGroups: [
      {
        title: "Worker & Domain",
        options: [
          {
            flags: "--provider",
            arg: "<name>",
            defaultVal: "cloudflare",
            description: "Deployment provider (`cloudflare`). Can also be passed positionally.",
          },
          {
            flags: "--name, --worker-name",
            arg: "<name>",
            defaultVal: "prozen-relay",
            description: "Cloudflare Worker name.",
          },
          {
            flags: "--bucket",
            arg: "<name>",
            defaultVal: "prozen-relay-assets",
            description: "Private R2 bucket name bound as `ASSETS_BUCKET`.",
          },
          {
            flags: "--domain",
            arg: "<host>",
            description: "Attach a Custom Domain route (e.g. `prozen.yourdomain.com`).",
          },
          {
            flags: "--no-workers-dev",
            description: "Disable the unprotected `*.workers.dev` route.",
          },
          {
            flags: "--workers-dev",
            description: "Re-enable the `*.workers.dev` route.",
          },
          {
            flags: "--host-email",
            arg: "<email>",
            description: "Host email for browser login and edit attribution (`PROZEN_HOST_EMAIL`).",
          },
          {
            flags: "--token",
            arg: "<secret>",
            description: "Explicit `PROZEN_HOST_SECRET` (reuses saved token or auto-generates a 64-char hex secret if omitted).",
          },
        ],
      },
      {
        title: "Cloudflare Zero Trust Access & OIDC",
        options: [
          {
            flags: "--cf-team-domain",
            arg: "<dom>",
            description: "Zero Trust team domain (`<team>.cloudflareaccess.com`).",
          },
          {
            flags: "--cf-aud",
            arg: "<aud>",
            description: "Zero Trust Access Application Audience (AUD) tag.",
          },
          {
            flags: "--cf-client-id",
            arg: "<id>",
            description: "Service Token Client ID (saved to local config/secrets).",
          },
          {
            flags: "--cf-client-secret",
            arg: "<sec>",
            description: "Service Token Client Secret (saved to local config/secrets).",
          },
          {
            flags: "--oidc-issuer",
            arg: "<url>",
            description: "Generic OIDC issuer URL (alternative to Cloudflare Access).",
          },
          {
            flags: "--oidc-jwks-uri",
            arg: "<url>",
            description: "Generic OIDC RS256 JWKS endpoint URL.",
          },
          {
            flags: "--oidc-aud",
            arg: "<aud>",
            description: "Generic OIDC expected audience.",
          },
        ],
      },
      {
        title: "Secrets & Advanced Options",
        options: [
          {
            flags: "--secrets-mode",
            arg: "<mode>",
            defaultVal: "json",
            description: "Secret storage backend: `json`, `env-file` (`dotenv`), `age`, `exec`, or `env`.",
          },
          {
            flags: "--secrets-file",
            arg: "<path>",
            description: "Custom path for `.env` or `secrets.env.age`.",
          },
          {
            flags: "--age-recipient",
            arg: "<key|file>",
            description: "`age` recipient public key or file when `--secrets-mode age` (repeatable).",
          },
          {
            flags: "--age-identity",
            arg: "<keyfile>",
            description: "`age` private identity keyfile when `--secrets-mode age`.",
          },
          {
            flags: "--secrets-cmd",
            arg: "<cmd>",
            description: "Injector wrapper command prefix when `--secrets-mode exec`.",
          },
          {
            flags: "--skip-bucket",
            description: "Skip creating the R2 bucket (recommended on upgrade deploys).",
          },
          {
            flags: "--skip-secret",
            description: "Skip uploading `PROZEN_HOST_SECRET` (recommended on upgrade deploys).",
          },
          {
            flags: "--cli",
            arg: "<cmd>",
            defaultVal: "auto-detect wrangler",
            description: "Override the Cloudflare CLI command (e.g. `wrangler`, `npx wrangler`, or `cf`).",
          },
          {
            flags: "-o, --out-dir",
            arg: "<dir>",
            description: "Keep the materialized Worker bundle (`worker.mjs`, `worker-assets.mjs`, `wrangler.toml`) in this directory.",
          },
        ],
      },
    ],
    examples: `prozen relay deploy cloudflare \\
  --domain prozen.yourdomain.com \\
  --host-email you@yourdomain.com

# Wire Zero Trust Access & disable *.workers.dev:
prozen relay deploy cloudflare \\
  --skip-bucket --skip-secret \\
  --domain prozen.yourdomain.com \\
  --no-workers-dev \\
  --cf-team-domain mylab.cloudflareaccess.com \\
  --cf-aud <aud-tag> \\
  --cf-client-id <client-id> \\
  --cf-client-secret <client-secret>

# Upgrade Worker after installing a newer prozen binary:
prozen relay deploy cloudflare --skip-bucket --skip-secret`,
  },
  {
    id: "relay-reset",
    name: "prozen relay reset",
    shortLabel: "relay reset",
    category: "relay",
    aliases: ["prozen relay purge"],
    summary:
      "Wipe session histories, branches, comments, and stored assets while keeping your Worker, R2 bucket, Zero Trust Access, and local config intact.",
    usage: ["prozen relay reset [sessionId|document.qmd] [options]"],
    notes: [
      "Runs in safe dry-run mode unless `-y` / `--yes` is passed.",
      "Passing a session ID or `--session` purges only that document's history while leaving other sessions and shared asset blobs untouched.",
    ],
    optionGroups: [
      {
        title: "Reset Options",
        options: [
          {
            flags: "-y, --yes",
            description: "Confirm and permanently wipe matching session histories and stored assets.",
          },
          {
            flags: "--session",
            arg: "<id|file>",
            description: "Purge only one specific session (can also be given positionally).",
          },
          {
            flags: "--keep-local",
            description: "Keep local `~/.config/prozen/published.json` records intact.",
          },
        ],
      },
    ],
    sharedGroups: ["relayConn"],
    examples: `prozen relay reset                            # dry-run preview
prozen relay reset --yes                      # wipe all sessions & R2 assets
prozen relay reset --session paper.qmd --yes  # purge one document only`,
  },
  {
    id: "relay-destroy",
    name: "prozen relay destroy",
    shortLabel: "relay destroy",
    category: "relay",
    aliases: ["prozen relay destroy cloudflare"],
    summary:
      "Purge private R2 objects, delete the Cloudflare Worker and R2 bucket, and clear local relay config.",
    usage: ["prozen relay destroy [cloudflare] [options]"],
    notes: [
      "Runs in safe dry-run mode unless `-y` / `--yes` is passed.",
      "Purges R2 objects through the Worker's host-only `DELETE /admin/assets` route so no S3 API keys are needed.",
      "Any Cloudflare Zero Trust Access Application or Service Token created in the Dashboard must be deleted separately in Cloudflare Zero Trust.",
    ],
    optionGroups: [
      {
        title: "Teardown Options",
        options: [
          {
            flags: "--provider",
            arg: "<name>",
            defaultVal: "cloudflare",
            description: "Provider to tear down (`cloudflare`). Can also be passed positionally.",
          },
          {
            flags: "-y, --yes",
            description: "Confirm and execute destructive teardown.",
          },
          {
            flags: "--name, --worker-name",
            arg: "<name>",
            defaultVal: "saved or prozen-relay",
            description: "Cloudflare Worker name to delete.",
          },
          {
            flags: "--bucket",
            arg: "<name>",
            defaultVal: "saved or prozen-relay-assets",
            description: "R2 bucket name to purge and delete.",
          },
          {
            flags: "--keep-bucket",
            description: "Delete the Worker (stop serving) without emptying or deleting the R2 bucket.",
          },
          {
            flags: "--keep-config",
            description: "Keep `~/.config/prozen/relay.json` and `published.json` entries intact.",
          },
          {
            flags: "--cli",
            arg: "<cmd>",
            defaultVal: "auto-detect wrangler",
            description: "Override the Cloudflare CLI command.",
          },
        ],
      },
    ],
    sharedGroups: ["relayConn"],
    examples: `prozen relay destroy cloudflare                     # dry-run preview
prozen relay destroy cloudflare --yes               # full teardown
prozen relay destroy cloudflare --yes --keep-bucket # delete Worker, retain R2`,
  },
  {
    id: "relay-export",
    name: "prozen relay export",
    shortLabel: "relay export",
    category: "relay",
    summary:
      "Export standalone Cloudflare Worker or self-hosted Docker + Caddy deployment bundles without deploying immediately.",
    usage: [
      "prozen relay export cloudflare [options]",
      "prozen relay export docker [options]",
    ],
    subItems: {
      heading: "Export Providers",
      keyLabel: "Provider",
      items: [
        {
          name: "cloudflare",
          description:
            "Writes `worker.mjs`, `worker-assets.mjs`, and `wrangler.toml` (default output dir: `./prozen-relay-cf`).",
        },
        {
          name: "docker",
          description:
            "Writes `Dockerfile`, `docker-compose.yml`, `Caddyfile`, `.env.example`, and `README.md` running `prozen relay serve` (default output dir: `./prozen-relay-docker`).",
        },
      ],
    },
    optionGroups: [
      {
        title: "Common Options",
        options: [
          {
            flags: "--provider",
            arg: "<cloudflare|docker>",
            description: "Bundle provider (usually passed as the positional argument).",
          },
          {
            flags: "-o, --out-dir",
            arg: "<dir>",
            defaultVal: "./prozen-relay-cf or ./prozen-relay-docker",
            description: "Destination directory for exported deployment files.",
          },
          {
            flags: "--domain",
            arg: "<host>",
            defaultVal: "prozen.example.com (docker)",
            description: "Custom domain written into `wrangler.toml` or `Caddyfile`.",
          },
        ],
      },
      {
        title: "Cloudflare Bundle Options (`export cloudflare`)",
        options: [
          {
            flags: "--name, --worker-name",
            arg: "<name>",
            defaultVal: "prozen-relay",
            description: "Worker name in `wrangler.toml`.",
          },
          {
            flags: "--bucket",
            arg: "<name>",
            defaultVal: "prozen-relay-assets",
            description: "R2 bucket name in `wrangler.toml`.",
          },
          {
            flags: "--no-workers-dev",
            description: "Set `workers_dev = false` in `wrangler.toml`.",
          },
          {
            flags: "--workers-dev",
            description: "Keep `workers_dev` enabled in `wrangler.toml`.",
          },
          {
            flags: "--host-email",
            arg: "<email>",
            description: "Set `PROZEN_HOST_EMAIL` under `[vars]`.",
          },
          {
            flags: "--cf-team-domain",
            arg: "<dom>",
            description: "Set `CF_ACCESS_TEAM_DOMAIN` under `[vars]`.",
          },
          {
            flags: "--cf-aud",
            arg: "<aud>",
            description: "Set `CF_ACCESS_AUD` under `[vars]`.",
          },
          {
            flags: "--oidc-issuer",
            arg: "<url>",
            description: "Set `PROZEN_OIDC_ISSUER` under `[vars]`.",
          },
          {
            flags: "--oidc-jwks-uri",
            arg: "<url>",
            description: "Set `PROZEN_OIDC_JWKS_URI` under `[vars]`.",
          },
          {
            flags: "--oidc-aud",
            arg: "<aud>",
            description: "Set `PROZEN_OIDC_AUD` under `[vars]`.",
          },
        ],
      },
      {
        title: "Docker Bundle Options (`export docker`)",
        options: [
          {
            flags: "-p, --port",
            arg: "<port>",
            defaultVal: "8787",
            description: "Internal relay container port exposed to Caddy.",
          },
        ],
      },
    ],
    examples: `prozen relay export cloudflare \\
  --out-dir ./my-relay \\
  --domain prozen.yourdomain.com \\
  --no-workers-dev

prozen relay export docker \\
  --out-dir ./prozen-relay-docker \\
  --domain prozen.yourdomain.com \\
  --port 8787`,
  },
];

export const CLI_ENV_VARS: EnvVarDoc[] = [
  {
    name: "PROZEN_CONFIG_DIR",
    scope: "CLI & Relay",
    defaultVal: "$XDG_CONFIG_HOME/prozen or ~/.config/prozen",
    description: "Directory holding `relay.json`, `published.json`, and local `.env` / `age` secret files.",
  },
  {
    name: "PROZEN_CACHE_DIR",
    scope: "Local preview",
    defaultVal: "$XDG_CACHE_HOME/prozen or ~/.cache/prozen",
    description: "Directory for persistent on-disk Pass-1 render caches.",
  },
  {
    name: "PROZEN_SESSIONS_FILE",
    scope: "Local preview & editors",
    defaultVal: "$XDG_RUNTIME_DIR/prozen/sessions.json",
    description: "Path to the active local preview sessions registry read by Neovim and VS Code/Positron bridges.",
  },
  {
    name: "PROZEN_RELAY_URL",
    scope: "Relay CLI",
    description: "Default relay base URL (overrides `relay.json`, overridden by `--relay`).",
  },
  {
    name: "PROZEN_RELAY_TOKEN",
    scope: "Relay CLI & serve",
    description: "Host admin secret for CLI requests (also accepted as fallback for `PROZEN_HOST_SECRET` in `relay serve`).",
  },
  {
    name: "PROZEN_HOST_EMAIL",
    scope: "Relay CLI & serve",
    description: "Default host email granted the `host` role.",
  },
  {
    name: "PROZEN_RELAY_HEADERS_JSON",
    scope: "Relay CLI",
    description: "JSON object of extra HTTP headers attached to relay admin requests (e.g. `{\"X-Custom\":\"val\"}`).",
  },
  {
    name: "CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET",
    scope: "Relay CLI",
    description: "Cloudflare Access Service Token headers attached automatically to host admin requests.",
  },
  {
    name: "NO_COLOR / FORCE_COLOR",
    scope: "CLI help",
    description: "Disable (`NO_COLOR=1`) or force (`FORCE_COLOR=1`) ANSI colors in `prozen --help` / `prozen help`.",
  },
  {
    name: "PROZEN_VERSION / PROZEN_INSTALL_DIR / PROZEN_REPO",
    scope: "Install scripts",
    defaultVal: "latest / ~/.local/bin / arnold-c/prozen",
    description: "Optional overrides for `install.sh` and `install.ps1` (pin a release tag, custom install directory, or fork).",
  },
];

export const NEOVIM_COMMANDS: Array<{ command: string; description: string }> = [
  { command: ":ProzenStart [target.qmd]", description: "Start or attach to a Prozen live preview server for the current or given file." },
  { command: ":ProzenSync", description: "Trigger a background Pass-1 Quarto re-sync." },
  { command: ":ProzenRender", description: "Trigger a background full Quarto render (writes final output HTML)." },
  { command: ":ProzenScrollSync", description: "Toggle cursor-following scroll sync in the preview browser." },
  { command: ":ProzenStop", description: "Stop the attached Prozen live preview server." },
  { command: ":ProzenStatus", description: "Show WebSocket connection, port, and autocmd status." },
];

export const NEOVIM_OPTIONS: Array<{ option: string; defaultVal: string; description: string }> = [
  { option: "bin", defaultVal: '"prozen"', description: "Path to the `prozen` CLI executable." },
  { option: "debounce_ms", defaultVal: "50", description: "Keystroke debounce interval (ms) before pushing buffer updates over WebSocket." },
  { option: "cursor_debounce_ms", defaultVal: "150", description: "Cursor movement debounce interval (ms) for scroll and caret sync." },
  { option: "scroll_sync", defaultVal: "true", description: "Enable cursor-following scroll sync by default." },
  { option: "auto_attach", defaultVal: "true", description: "Automatically attach to a running Prozen session when opening a watched `.qmd` buffer." },
];

export const VSCODE_COMMANDS: Array<{ title: string; id: string; description: string }> = [
  { title: "Prozen: Start Preview", id: "prozen.start", description: "Start or attach to a Prozen live preview server." },
  { title: "Prozen: Re-sync Preview", id: "prozen.sync", description: "Trigger a background Pass-1 Quarto preview re-sync." },
  { title: "Prozen: Full Quarto Render", id: "prozen.render", description: "Run a full Quarto render in the background." },
  { title: "Prozen: Toggle Scroll Sync", id: "prozen.toggleScrollSync", description: "Toggle cursor-following scroll sync in the preview browser." },
  { title: "Prozen: Stop Preview", id: "prozen.stop", description: "Stop the attached Prozen preview server." },
];

export const VSCODE_SETTINGS: Array<{ setting: string; defaultVal: string; description: string }> = [
  { setting: "prozen.binaryPath", defaultVal: '"prozen"', description: "Path to the `prozen` CLI executable." },
];

export const BROWSER_AUTOCOMPLETE_TRIGGERS: Array<{ trigger: string; scope: string; description: string }> = [
  {
    trigger: "@",
    scope: "Citations & Quarto xrefs",
    description:
      "Completes BibTeX/CSL citations (`@key`, updated live when `.bib` files change) and Quarto cross-references (`@sec-*`, `@fig-*`, `@tbl-*`, `@eq-*`, `@lst-*`, `@thm-*`, etc.) across the root `.qmd` and all `{{< include >}}` files—including live unsynced labels and `#| label:` cells. Skips email addresses and inline code spans.",
  },
  {
    trigger: "](#",
    scope: "Custom HTML anchors & fragments",
    description:
      "Inside Markdown links (`[text](#...)`), completes any custom HTML anchor (`<span id=\"...\">`, `<div id=\"...\">`), Pandoc `{#id}` heading/div/span, and Quarto xref target across all included files.",
  },
  {
    trigger: "[^",
    scope: "Footnotes",
    description:
      "Completes existing `[^label]:` footnote definitions across the root `.qmd` and all included `.qmd` files with a preview of the footnote text.",
  },
  {
    trigger: "\\ (inside $...$ or $$...$$)",
    scope: "KaTeX math commands & symbols",
    description:
      "Inside inline or display equations, completes common KaTeX math symbols and commands (Greek letters, `\\frac`, `\\sqrt`, `\\sum`, `\\int`, operators, relations, arrows, delimiters, and `\\begin{aligned}`/`cases`/`bmatrix`/`pmatrix`) with Unicode previews and Tab-jumpable snippet placeholders. Ignored in prose, code, and `\\\\` row breaks.",
  },
];

export const BROWSER_EDITOR_KEYBINDINGS: Array<{ key: string; description: string }> = [
  { key: "Tab / Enter", description: "Accept the highlighted autocomplete suggestion. After inserting a KaTeX snippet (e.g. `\\frac{}{}`), `Tab` / `Shift-Tab` jumps between placeholders." },
  { key: "Ctrl+Space", description: "Explicitly open autocomplete at the cursor (including bare `\\` inside equations)." },
  { key: "Escape", description: "Close an open autocomplete popup or clear an active snippet first; press again to close the inline block editor." },
  { key: "Cmd/Ctrl+Enter", description: "Finish editing and close the inline block editor." },
];
