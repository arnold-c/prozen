/**
 * Color-coded, nested per-subcommand CLI help renderer for Prozen.
 *
 * Supports:
 *   - `prozen --help` / `prozen help`
 *   - `prozen <command> --help` (`publish`, `update`, `ls`, `pull`, `log`, `access`, `revoke`, `restore`, `relay`)
 *   - `prozen relay <subcommand> --help` (`config`, `status`, `serve`, `deploy`, `destroy`, `export`)
 *   - `prozen relay <deploy|destroy|export> <provider> --help` (`cloudflare`, `docker`)
 *   - `prozen help [command...]`
 */

export interface HelpRenderOptions {
  version?: string;
  defaultPort?: number;
  /** Override ANSI color detection (defaults to TTY check honoring NO_COLOR / FORCE_COLOR) */
  color?: boolean;
}

export interface HelpOptionItem {
  flags: string;
  arg?: string;
  description: string;
}

export interface HelpCommandItem {
  name: string;
  description: string;
}

export interface HelpSection {
  title: string;
  kind: "commands" | "options";
  items: HelpCommandItem[] | HelpOptionItem[];
}

export interface HelpPage {
  title: string;
  summary: string;
  usage: string[];
  notes?: string[];
  sections: HelpSection[];
  examples?: string[];
  footer?: string;
}

export function shouldUseColor(env: Record<string, string | undefined> = process.env): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined) return env.FORCE_COLOR !== "0";
  return Boolean(process.stdout.isTTY);
}

interface AnsiPalette {
  boldCyan: (s: string) => string;
  boldYellow: (s: string) => string;
  boldGreen: (s: string) => string;
  cyan: (s: string) => string;
  magenta: (s: string) => string;
  dim: (s: string) => string;
  bold: (s: string) => string;
}

function makePalette(enabled: boolean): AnsiPalette {
  const wrap = (code: string) => (s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
  return {
    boldCyan: wrap("1;36"),
    boldYellow: wrap("1;33"),
    boldGreen: wrap("1;32"),
    cyan: wrap("36"),
    magenta: wrap("35"),
    dim: wrap("2"),
    bold: wrap("1"),
  };
}

function colorizeUsageLine(line: string, p: AnsiPalette): string {
  // Highlight `prozen` + leading command tokens, `<placeholders>`, and `[options]`
  const tokens = line.split(" ");
  let seenPlaceholderOrFlag = false;
  return tokens
    .map((tok, idx) => {
      if (idx === 0 && tok === "prozen") return p.boldCyan(tok);
      if (!seenPlaceholderOrFlag && /^[a-z0-9-]+$/i.test(tok)) {
        return p.boldGreen(tok);
      }
      seenPlaceholderOrFlag = true;
      if (tok.startsWith("<") && tok.endsWith(">")) return p.magenta(tok);
      if (tok.startsWith("[") && tok.endsWith("]")) return p.dim(tok);
      if (tok.startsWith("-")) return p.cyan(tok);
      return tok;
    })
    .join(" ");
}

function colorizeExampleLine(line: string, p: AnsiPalette): string {
  const commentIdx = line.indexOf("  #");
  const cmdPart = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
  const commentPart = commentIdx >= 0 ? line.slice(commentIdx) : "";

  const coloredCmd = cmdPart
    .split(" ")
    .map((tok, idx) => {
      if (idx === 0 && tok === "prozen") return p.boldCyan(tok);
      if (tok.startsWith("-")) return p.cyan(tok);
      if (tok.startsWith("<") && tok.endsWith(">")) return p.magenta(tok);
      return tok;
    })
    .join(" ");

  return `${p.dim("$")} ${coloredCmd}${commentPart ? p.dim(commentPart) : ""}`;
}

function renderPage(page: HelpPage, p: AnsiPalette, versionSuffix?: string): string {
  const lines: string[] = [];

  const titleLine = versionSuffix
    ? `${p.boldCyan(page.title)} ${p.dim(`v${versionSuffix}`)} ${p.dim("—")} ${page.summary}`
    : `${p.boldCyan(page.title)} ${p.dim("—")} ${page.summary}`;
  lines.push(titleLine, "");

  lines.push(p.boldYellow("Usage:"));
  for (const u of page.usage) {
    lines.push(`  ${colorizeUsageLine(u, p)}`);
  }

  if (page.notes && page.notes.length > 0) {
    lines.push("");
    for (const note of page.notes) {
      lines.push(`  ${p.dim(note)}`);
    }
  }

  for (const section of page.sections) {
    lines.push("", p.boldYellow(`${section.title}:`));
    if (section.kind === "commands") {
      const items = section.items as HelpCommandItem[];
      const width = Math.max(12, ...items.map((i) => i.name.length));
      for (const item of items) {
        const pad = " ".repeat(width - item.name.length + 2);
        lines.push(`  ${p.boldGreen(item.name)}${pad}${item.description}`);
      }
    } else {
      const items = section.items as HelpOptionItem[];
      const plainLabels = items.map((i) => (i.arg ? `${i.flags} ${i.arg}` : i.flags));
      const width = Math.max(18, ...plainLabels.map((l) => l.length));
      items.forEach((item, idx) => {
        const plain = plainLabels[idx]!;
        const pad = " ".repeat(width - plain.length + 2);
        const coloredFlags = item.arg
          ? `${p.cyan(item.flags)} ${p.magenta(item.arg)}`
          : p.cyan(item.flags);
        lines.push(`  ${coloredFlags}${pad}${item.description}`);
      });
    }
  }

  if (page.examples && page.examples.length > 0) {
    lines.push("", p.boldYellow("Examples:"));
    for (const ex of page.examples) {
      lines.push(`  ${colorizeExampleLine(ex, p)}`);
    }
  }

  if (page.footer) {
    lines.push("", p.dim(page.footer));
  }

  return lines.join("\n");
}

const RELAY_CONNECTION_OPTIONS: HelpOptionItem[] = [
  { flags: "--relay, --url", arg: "<url>", description: "Override relay URL (default: ~/.config/prozen/relay.json)" },
  { flags: "--token", arg: "<secret>", description: "Override host admin secret (or PROZEN_RELAY_TOKEN)" },
  { flags: "-H, --header", arg: "<Name: val>", description: "Attach extra HTTP header (repeatable)" },
  { flags: "--cf-client-id", arg: "<id>", description: "Cloudflare Access Service Token Client ID" },
  { flags: "--cf-client-secret", arg: "<sec>", description: "Cloudflare Access Service Token Client Secret" },
];

const PASS1_RENDER_OPTIONS: HelpOptionItem[] = [
  { flags: "--render", description: "Force a fresh Pass-1 shadow render (bypass cache)" },
  { flags: "--full-render", description: "Run a full quarto render before Pass-1 upload" },
  { flags: "--render-cmd", arg: "<cmd>", description: "Custom shell command for --full-render" },
  { flags: "--reuse-html", arg: "[path]", description: "Reuse an existing rendered HTML instead of running Pass 1" },
  { flags: "--reuse-site", arg: "<dir>", description: "Reuse an existing rendered Quarto website/book output dir (_site/_book)" },
  { flags: "--project", description: "Force multi-page Quarto website/book project mode" },
  { flags: "--single", description: "Force single-document mode even inside a website/book project" },
  { flags: "--no-cache", description: "Disable persistent Pass-1 disk cache" },
  { flags: "--cache-loc", arg: "<tmp|adjacent>", description: "Where to keep Pass-1 _files/ cache (default: tmp)" },
  { flags: "--quarto-bin", arg: "<path>", description: "Path to the quarto executable (default: quarto)" },
  { flags: "--quarto-args", arg: "<args>", description: "Extra space-separated args passed to quarto render" },
];

const HELP_FLAG: HelpOptionItem = {
  flags: "-h, --help",
  description: "Show help for this command",
};

function buildHelpPages(defaultPort: number): Record<string, HelpPage> {
  return {
    "": {
      title: "prozen",
      summary: "Fast keystroke-level live prose previewer & air-gapped collaborator for Quarto",
      usage: [
        "prozen <document.qmd|project-dir> [preview options] [-- <quarto render args...>]",
        "prozen <command> [options]",
      ],
      sections: [
        {
          title: "Preview Options",
          kind: "options",
          items: [
            { flags: "-p, --port", arg: "<port>", description: `Port to bind on (default: ${defaultPort}, falls back if busy)` },
            { flags: "--host", arg: "<host>", description: "Host address to bind on (default: 127.0.0.1)" },
            { flags: "-o, --open", description: "Open browser automatically on startup" },
            { flags: "--no-browser", description: "Do not open a browser tab (default)" },
            { flags: "--render", description: "Force a fresh Pass-1 shadow render (bypass cache)" },
            { flags: "--full-render", description: "Run a real full quarto render (or --render-cmd) first" },
            { flags: "--render-cmd", arg: "<cmd>", description: "Custom shell command for --full-render / UI Render" },
            { flags: "--cache-loc", arg: "<tmp|adjacent>", description: "Where to store Pass-1 _files/ cache (default: tmp)" },
            { flags: "--no-cache", description: "Disable persistent on-disk Pass-1 caching" },
            { flags: "--reuse-html", arg: "[path]", description: "Attach to an existing rendered HTML instead of Pass 1" },
            { flags: "--reuse-site", arg: "<dir>", description: "Reuse an existing rendered Quarto website/book output dir (_site/_book)" },
            { flags: "--project", description: "Force multi-page Quarto website/book project mode" },
            { flags: "--single", description: "Force single-document mode even inside a website/book project" },
            { flags: "--no-edit, --read-only", description: "Disable in-browser prose editing (preview-only)" },
            { flags: "--quarto-bin", arg: "<path>", description: "Path to the quarto executable (default: quarto)" },
            { flags: "--quarto-args", arg: "<args>", description: "Extra space-separated args passed to quarto render" },
            { flags: "-v, --version", description: "Show version" },
            HELP_FLAG,
          ],
        },
        {
          title: "Remote Collaboration Commands",
          kind: "commands",
          items: [
            { name: "publish", description: "Publish a Quarto document to a new Prozen Relay session" },
            { name: "update", description: "Refresh Pass-1 HTML/computations on an existing session (preserves prose)" },
            { name: "ls", description: "List published sessions (IDs, status, branches, URLs)" },
            { name: "pull", description: "Verify & 3-way merge remote prose edits (single or all branches)" },
            { name: "log", description: "Show remote revision tree, branches, authors, and diff stats" },
            { name: "access", description: "Inspect or update collaborator roles, branch scopes, history & comment levels" },
            { name: "revoke", description: "Immediately disable collaborator access (keeps history pullable)" },
            { name: "restore", description: "Re-enable collaborator access on a revoked session" },
            { name: "relay", description: "Configure, check, self-host, deploy, destroy, or export a relay" },
            { name: "completion", description: "Generate shell completion script (bash, zsh, fish, powershell)" },
            { name: "help", description: "Show help for any command or nested subcommand" },
          ],
        },
      ],
      examples: [
        "prozen paper.qmd -o                           # local live prose preview",
        "prozen my-book/ -o                            # preview whole Quarto book or website",
        "prozen publish paper.qmd --editors a@uni.edu  # share via Zero Trust Access",
        "prozen update paper.qmd --render              # refresh plots/tables, keep prose",
        "prozen pull paper.qmd --all-branches          # pull all branches to jj/git",
      ],
      footer: "Run 'prozen <command> --help' or 'prozen help <command>' for command-specific options.",
    },

    publish: {
      title: "prozen publish",
      summary: "Render locally and create a new Prozen Relay session (Pass-1 HTML, assets, prose, and access policy)",
      usage: ["prozen publish <document.qmd|project-dir> [options] [-- <quarto render args...>]"],
      notes: [
        "Creates a new session. To refresh an already-published session, run 'prozen update <document.qmd|sessionId>'.",
        "If an active session already exists for the document, pass --new to create a separate isolated session.",
      ],
      sections: [
        {
          title: "Session & Access Control",
          kind: "options",
          items: [
            { flags: "--session", arg: "<id>", description: "Explicitly name the new remote session ID" },
            { flags: "--new", description: "Create a brand-new isolated session even if one already exists" },
            { flags: "--title", arg: "<text>", description: "Custom display title for the session" },
            { flags: "-m, --message", arg: "<msg>", description: "Initial revision message recorded in history" },
            { flags: "--host-email", arg: "<email>", description: "Host email granted 'host' role via Access/OIDC" },
            { flags: "--editors", arg: "<emails>", description: "Comma-separated collaborator emails with edit+branch access" },
            { flags: "--commenters", arg: "<emails>", description: "Comma-separated emails with comment access (default: main + history, own comments)" },
            { flags: "--viewers", arg: "<emails>", description: "Comma-separated emails with read-only access (default: main only, no history)" },
            { flags: "--commenter-all-branches", description: "Allow commenters to view & switch across all branches (default: main only)" },
            { flags: "--commenter-branches", arg: "<scope>", description: "Commenter branch scope: main, all, or comma-separated branch IDs" },
            { flags: "--no-commenter-history", description: "Hide revision history from commenters (default: main history visible)" },
            { flags: "--commenter-level", arg: "<lvl>", description: "Default commenter level: own (default), resolve, moderate, or none" },
            { flags: "--viewer-history", description: "Opt viewers into inspecting revision history (default: hidden)" },
            { flags: "--viewer-all-branches", description: "Opt viewers into viewing all branches (default: main only)" },
            { flags: "--viewer-branches", arg: "<scope>", description: "Viewer branch scope: main, all, or comma-separated branch IDs" },
            { flags: "--grant", arg: "<email:rules>", description: "Per-collaborator rules (repeatable), e.g. bob@uni.edu:all-branches,resolve" },
            { flags: "--with-tokens", description: "Generate capability invite tokens (?token=...) for URLs" },
            { flags: "--require-token", description: "Require both OAuth/Access login AND a valid invite token" },
            { flags: "--edit-token", arg: "<tok>", description: "Explicit editor capability token" },
            { flags: "--comment-token", arg: "<tok>", description: "Explicit commenter capability token" },
            { flags: "--view-token", arg: "<tok>", description: "Explicit viewer capability token" },
            { flags: "--expires", arg: "<ttl|ISO>", description: "Session expiration (e.g. 7d, 24h, 30m, or ISO date)" },
          ],
        },
        {
          title: "Pass-1 Render Options",
          kind: "options",
          items: PASS1_RENDER_OPTIONS,
        },
        {
          title: "Relay Connection",
          kind: "options",
          items: [...RELAY_CONNECTION_OPTIONS, HELP_FLAG],
        },
      ],
      examples: [
        "prozen publish paper.qmd --editors alice@uni.edu --commenters rev@uni.edu --expires 7d",
        "prozen publish paper.qmd --commenters bob@uni.edu,carol@uni.edu --grant bob@uni.edu:all-branches,resolve",
        "prozen publish paper.qmd --viewers reader@uni.edu --viewer-history  # opt viewer into history",
        "prozen publish paper.qmd --new --editors group2@lab.org  # separate isolated group",
      ],
    },

    update: {
      title: "prozen update",
      summary: "Refresh Pass-1 HTML, assets, and computations on an existing session while preserving collaborator prose",
      usage: ["prozen update <document.qmd|project-dir|sessionId> [options] [-- <quarto render args...>]"],
      notes: [
        "Preserves collaborator prose edits, comments, and access permissions by default (3-way merges non-conflicting host .qmd changes).",
        "Pass --overwrite to sync local .qmd files onto the target branch (non-destructive: auto-checkpoints prior remote state first).",
        "To inspect or change collaborator permissions without re-rendering, use 'prozen access'.",
      ],
      sections: [
        {
          title: "Update Options",
          kind: "options",
          items: [
            { flags: "--session", arg: "<id>", description: "Target a specific remote session ID (when a file has multiple sessions)" },
            { flags: "--overwrite", description: "Overwrite target branch prose with local .qmd files (auto-checkpoints prior state)" },
            { flags: "-b, --branch", arg: "<name>", description: "Target a single branch (default: main for --overwrite)" },
            { flags: "--all-branches", description: "Refresh Pass-1 HTML across all active branches (default); with --overwrite, overwrite all branches" },
            { flags: "--no-all-branches", description: "Refresh only the target branch" },
            { flags: "-m, --message", arg: "<msg>", description: "Revision message recorded in history" },
            { flags: "--title", arg: "<text>", description: "Update display title for the session" },
          ],
        },
        {
          title: "Pass-1 Render Options",
          kind: "options",
          items: PASS1_RENDER_OPTIONS,
        },
        {
          title: "Relay Connection",
          kind: "options",
          items: [...RELAY_CONNECTION_OPTIONS, HELP_FLAG],
        },
      ],
      examples: [
        "prozen update paper.qmd --render -m \"Updated model figures\"",
        "prozen update paper-0cfb551b --render                            # target by session ID",
        "prozen update paper.qmd --overwrite --render -m \"Sync local .qmd fixes\"",
        "prozen update paper.qmd --branch alt-draft --no-all-branches     # refresh one branch only",
      ],
    },

    ls: {
      title: "prozen ls",
      summary: "List published Prozen sessions (merges local registry and remote relay index)",
      usage: ["prozen ls [document.qmd|sessionId] [options]"],
      notes: ["Alias: 'prozen list'. Use returned session IDs with update/pull/log/access/revoke/restore when a file has multiple sessions."],
      sections: [
        {
          title: "Options",
          kind: "options",
          items: [
            { flags: "--json", description: "Output machine-readable JSON array" },
            { flags: "--local", description: "Show only local ~/.config/prozen/published.json (skip remote query)" },
            ...RELAY_CONNECTION_OPTIONS,
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen ls",
        "prozen ls paper.qmd  # filter sessions for one document",
        "prozen ls --json",
      ],
    },

    pull: {
      title: "prozen pull",
      summary: "Download, locally verify prose-only invariant, and 3-way merge remote edits",
      usage: ["prozen pull <document.qmd|project-dir|sessionId> [options]"],
      notes: ["Works even after 'prozen revoke'. If multiple sessions exist for a file, pass the session ID from 'prozen ls'."],
      sections: [
        {
          title: "Branch & VCS Options",
          kind: "options",
          items: [
            { flags: "-b, --branch", arg: "<name>", description: "Pull a specific remote branch (default: main)" },
            { flags: "-r, --rev", arg: "<revId>", description: "Pull a specific historical revision snapshot" },
            { flags: "--all-branches", description: "Pull EVERY remote branch into its own jj bookmark or git branch" },
            { flags: "--branch-prefix", arg: "<pfx>", description: "Prefix for --all-branches names (default: prozen/)" },
            { flags: "--jj", description: "Single branch: replay checkpoints as jj revisions; --all-branches: force jj bookmarks" },
            { flags: "--git", description: "Single branch: replay checkpoints as git commits; --all-branches: force git branches" },
            { flags: "--replay", description: "Replay named checkpoints 1:1 as commits/revisions, folding auto saves (default)" },
            { flags: "--all-revisions", description: "Replay every remote revision individually, including auto checkpoints" },
            { flags: "--squash", description: "Collapse the entire pulled branch diff into a single squashed commit/revision" },
          ],
        },
        {
          title: "Safety & Preview",
          kind: "options",
          items: [
            { flags: "--dry-run", description: "Show diffs, stats, and open comments without writing files or VCS" },
            { flags: "--allow-unsafe", description: "Bypass local prose-only & file-allowlist security checks (inspect only)" },
          ],
        },
        {
          title: "Relay Connection",
          kind: "options",
          items: [...RELAY_CONNECTION_OPTIONS, HELP_FLAG],
        },
      ],
      examples: [
        "prozen pull paper.qmd --dry-run",
        "prozen pull paper.qmd --jj",
        "prozen pull paper.qmd --git",
        "prozen pull paper.qmd --all-branches             # auto-detects jj or git",
        "prozen pull paper-0cfb551b --branch alt-draft --dry-run",
      ],
    },

    log: {
      title: "prozen log",
      summary: "Show the remote revision DAG, branches, verified authors, and diff stats",
      usage: ["prozen log <document.qmd|sessionId> [options]"],
      sections: [
        {
          title: "Options",
          kind: "options",
          items: [
            { flags: "--json", description: "Output raw revision tree JSON" },
            ...RELAY_CONNECTION_OPTIONS,
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen log paper.qmd",
        "prozen log paper-0cfb551b --json",
      ],
    },

    access: {
      title: "prozen access",
      summary: "Inspect or update collaborator roles, branch visibility, history access, and comment privileges",
      usage: [
        "prozen access <document.qmd|sessionId> [options]",
      ],
      notes: [
        "Run with no modification flags to display the current live access policy from the relay.",
        "Role defaults: viewers see main only with no history; commenters see main + main's history with own-comment actions.",
        "Updates take effect immediately without re-rendering Quarto; connected collaborators whose permissions changed auto-reconnect.",
      ],
      sections: [
        {
          title: "Role Lists",
          kind: "options",
          items: [
            { flags: "--add-editor", arg: "<emails>", description: "Add or promote email(s) to editor (repeatable, comma-separated)" },
            { flags: "--add-commenter", arg: "<emails>", description: "Add or assign email(s) as commenter" },
            { flags: "--add-viewer", arg: "<emails>", description: "Add or assign email(s) as viewer" },
            { flags: "--remove", arg: "<emails>", description: "Remove collaborator email(s) and clear their overrides" },
            { flags: "--editors", arg: "<emails>", description: "Replace the entire editor allowlist" },
            { flags: "--commenters", arg: "<emails>", description: "Replace the entire commenter allowlist" },
            { flags: "--viewers", arg: "<emails>", description: "Replace the entire viewer allowlist" },
            { flags: "--host-email", arg: "<email>", description: "Update session host email" },
          ],
        },
        {
          title: "Viewing & Comment Privileges",
          kind: "options",
          items: [
            { flags: "--commenter-all-branches", description: "Open all branches to commenters (default: main only)" },
            { flags: "--no-commenter-all-branches", description: "Restrict commenters back to main branch only" },
            { flags: "--commenter-branches", arg: "<scope>", description: "Set commenter branches: main, all, or comma-separated IDs" },
            { flags: "--commenter-history", description: "Allow commenters to inspect revision history (default)" },
            { flags: "--no-commenter-history", description: "Hide revision history from commenters" },
            { flags: "--commenter-level", arg: "<lvl>", description: "Default commenter actions: own, resolve, moderate, or none" },
            { flags: "--viewer-history", description: "Opt viewers into viewing revision history (default: hidden)" },
            { flags: "--no-viewer-history", description: "Hide revision history from viewers" },
            { flags: "--viewer-all-branches", description: "Opt viewers into viewing all branches (default: main only)" },
            { flags: "--no-viewer-all-branches", description: "Restrict viewers back to main branch only" },
            { flags: "--viewer-branches", arg: "<scope>", description: "Set viewer branches: main, all, or comma-separated IDs" },
            { flags: "--grant", arg: "<email:rules>", description: "Per-collaborator override (rules: history|no-history, main-only|all-branches|branches=b1+b2, own|resolve|moderate|none)" },
            { flags: "--reset-grant", arg: "<emails|all>", description: "Clear per-collaborator override(s) back to role defaults" },
            { flags: "--expires", arg: "<ttl|ISO|never>", description: "Set, extend, or clear session expiration" },
            { flags: "--require-token / --no-require-token", description: "Toggle requiring an invite token alongside OAuth" },
            { flags: "--json", description: "Output raw JSON access policy" },
          ],
        },
        {
          title: "Relay Connection",
          kind: "options",
          items: [...RELAY_CONNECTION_OPTIONS, HELP_FLAG],
        },
      ],
      examples: [
        "prozen access paper.qmd                                                      # inspect live access policy",
        "prozen access paper.qmd --commenter-all-branches                             # let commenters see all branches",
        "prozen access paper.qmd --grant bob@uni.edu:branches=main+draft-1,resolve    # custom branch & comment level",
        "prozen access paper.qmd --add-viewer dave@uni.edu --grant dave@uni.edu:history",
        "prozen access paper.qmd --reset-grant bob@uni.edu                            # revert to role default",
      ],
    },

    revoke: {
      title: "prozen revoke",
      summary: "Immediately disable collaborator access on a shared session (returns 410 Gone)",
      usage: ["prozen revoke <document.qmd|sessionId> [options]"],
      notes: [
        "Edit history stays intact on the relay so you can still run 'prozen log', 'prozen pull', or 'prozen restore'.",
        "If multiple sessions exist for a file, run 'prozen ls' and pass the exact session ID.",
      ],
      sections: [
        {
          title: "Options",
          kind: "options",
          items: [...RELAY_CONNECTION_OPTIONS, HELP_FLAG],
        },
      ],
      examples: [
        "prozen revoke paper.qmd",
        "prozen revoke paper-0cfb551b",
      ],
    },

    restore: {
      title: "prozen restore",
      summary: "Re-enable collaborator access on a previously revoked session",
      usage: ["prozen restore <document.qmd|sessionId> [options]"],
      notes: [
        "Restores web access with all branches, revision history, comments, and tokens preserved.",
        "If multiple sessions exist for a file, run 'prozen ls' and pass the exact session ID.",
      ],
      sections: [
        {
          title: "Options",
          kind: "options",
          items: [
            { flags: "--expires", arg: "<ttl|ISO>", description: "Optionally set or extend session expiration (e.g. 7d, 24h)" },
            ...RELAY_CONNECTION_OPTIONS,
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen restore paper.qmd",
        "prozen restore paper-0cfb551b --expires 7d",
      ],
    },

    relay: {
      title: "prozen relay",
      summary: "Manage relay configuration, check health, self-host, deploy, destroy, or export",
      usage: ["prozen relay <subcommand> [options]"],
      sections: [
        {
          title: "Subcommands",
          kind: "commands",
          items: [
            { name: "config", description: "View, update, or clear saved profile (~/.config/prozen/relay.json)" },
            { name: "secrets", description: "Configure or migrate secrets (.env, age encryption, pass-cli/op run, env)" },
            { name: "status", description: "Check relay health, configured URL, token, and auth headers" },
            { name: "serve", description: "Self-host a persistent Prozen relay (local disk or S3 + OIDC/Access)" },
            { name: "deploy", description: "Deploy Worker + SQLite Durable Objects + R2 bucket to Cloudflare" },
            { name: "reset", description: "Purge all session histories & R2 assets while keeping Worker & Zero Trust" },
            { name: "destroy", description: "Purge R2 & tear down a deployed Cloudflare relay + local config" },
            { name: "export", description: "Export standalone Cloudflare or Docker + Caddy deployment bundles" },
          ],
        },
      ],
      examples: [
        "prozen relay deploy cloudflare --domain prozen.yourdomain.com --host-email you@yourdomain.com",
        "prozen relay status",
        "prozen relay destroy cloudflare --yes",
      ],
      footer: "Run 'prozen relay <subcommand> --help' for subcommand-specific options.",
    },

    "relay config": {
      title: "prozen relay config",
      summary: "Inspect, save, or clear your default relay profile (~/.config/prozen/relay.json, mode 0600)",
      usage: ["prozen relay config [options]"],
      notes: ["Run with no flags to print the current saved profile (secret is masked)."],
      sections: [
        {
          title: "Options",
          kind: "options",
          items: [
            { flags: "--url, --relay", arg: "<url>", description: "Save default relay base URL" },
            { flags: "--token", arg: "<secret>", description: "Save host admin secret (PROZEN_HOST_SECRET)" },
            { flags: "--generate-token", description: "Generate and save a random 64-char hex host secret" },
            { flags: "--host-email", arg: "<email>", description: "Save default host email for browser login attribution" },
            { flags: "--provider", arg: "<name>", description: "Optional provider label (e.g. cloudflare, self-hosted)" },
            { flags: "-H, --header", arg: "<Name: val>", description: "Add/merge a custom auth header (repeatable)" },
            { flags: "--replace-headers", description: "Replace all saved headers instead of merging" },
            { flags: "--cf-client-id", arg: "<id>", description: "Save Cloudflare Access Service Token Client ID header" },
            { flags: "--cf-client-secret", arg: "<sec>", description: "Save Cloudflare Access Service Token Client Secret header" },
            { flags: "--clear", description: "Delete ~/.config/prozen/relay.json" },
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen relay config",
        "prozen relay config --url https://prozen.yourdomain.com --generate-token --host-email you@uni.edu",
        "prozen relay config --clear",
      ],
    },

    "relay secrets": {
      title: "prozen relay secrets",
      summary: "Configure or migrate relay secrets to .env, age-encrypted files, Proton Pass (pass-cli), or env vars",
      usage: [
        "prozen relay secrets [status]",
        "prozen relay secrets <init|migrate> <env-file|age|pass-cli|exec|env|json> [options]",
      ],
      notes: [
        "Works both before initial deploy ('init') and after deploy ('migrate') to scrub plaintext secrets from relay.json.",
        "In 'exec' / 'pass-cli' mode, prozen automatically wraps relay commands with your injector (e.g. pass-cli run --env-file ... --) unless PROZEN_RELAY_TOKEN is already in your shell env.",
        "Proton Pass tip: name-based pass://<vault>/<item> URIs scan and decrypt the entire vault on each run (slow on large vaults). Pass Share ID and Item ID to --vault/--item (from 'pass-cli vault list --output json' and 'pass-cli item list --share-id <id> --output json') for fast direct lookups, or preload a shell with 'pass-cli run --env-file ~/.config/prozen/secrets.env -- $SHELL'.",
      ],
      sections: [
        {
          title: "Backends",
          kind: "commands",
          items: [
            { name: "env-file", description: "Store secrets in ~/.config/prozen/.env (mode 0600), keeping relay.json secret-free" },
            { name: "age", description: "Encrypt secrets with age into ~/.config/prozen/secrets.env.age (decrypted in memory only)" },
            { name: "pass-cli", description: "Generate pass:// secrets.env template & auto-inject via Proton Pass 'pass-cli run'" },
            { name: "exec", description: "Auto-inject via any password-manager CLI wrapper (e.g. 'op run --env-file ... --')" },
            { name: "env", description: "Never store secrets on disk; read purely from environment variables" },
            { name: "json", description: "Store secrets inside ~/.config/prozen/relay.json (mode 0600, default)" },
          ],
        },
        {
          title: "Options",
          kind: "options",
          items: [
            { flags: "--file, --env-file", arg: "<path>", description: "Custom path for .env, secrets.env.age, or pass:// template" },
            { flags: "-r, --recipient", arg: "<key|file>", description: "age public key (age1...) or recipients file (repeatable)" },
            { flags: "-i, --identity", arg: "<keyfile>", description: "age private key identity file used for decryption (-i)" },
            { flags: "-p, --passphrase", description: "Encrypt/decrypt age file with an interactive passphrase" },
            { flags: "--vault", arg: "<name|share-id>", description: "Proton Pass vault name or Share ID for pass-cli template (default: Personal; Share ID avoids full-vault scans)" },
            { flags: "--item", arg: "<name|item-id>", description: "Proton Pass item title or Item ID for pass-cli template (default: Prozen Relay; Item ID avoids full-vault scans)" },
            { flags: "--cmd, --command", arg: "<cmd>", description: "Custom wrapper command prefix for 'exec' mode" },
            { flags: "--show-secrets", description: "Print unmasked current secret values once while migrating to external vault" },
            { flags: "-y, --yes", description: "Confirm scrubbing plaintext secrets from relay.json after saving to vault" },
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen relay secrets status",
        "prozen relay secrets migrate env-file",
        "prozen relay secrets migrate age -r age1... -i ~/.config/age/keys.txt",
        "prozen relay secrets migrate pass-cli --vault Personal --item \"Prozen Relay\"",
        "prozen relay secrets migrate exec --cmd \"op run --env-file ~/.config/prozen/secrets.env --\" --yes",
      ],
    },

    "relay status": {
      title: "prozen relay status",
      summary: "Check connectivity, /health status, and active auth headers for your relay",
      usage: ["prozen relay status [options]"],
      sections: [
        {
          title: "Options",
          kind: "options",
          items: [...RELAY_CONNECTION_OPTIONS, HELP_FLAG],
        },
      ],
      examples: [
        "prozen relay status",
        "prozen relay status --relay https://prozen.yourdomain.com",
      ],
    },

    "relay serve": {
      title: "prozen relay serve",
      summary: "Run a self-hosted persistent Prozen relay (no Cloudflare lock-in)",
      usage: ["prozen relay serve [options]"],
      notes: ["All options also read from corresponding environment variables (PORT, PROZEN_HOST_SECRET, PROZEN_S3_*, PROZEN_OIDC_*, CF_ACCESS_*)."],
      sections: [
        {
          title: "Server & Local Storage",
          kind: "options",
          items: [
            { flags: "-p, --port", arg: "<port>", description: "HTTP/WS port to listen on (default: 8787)" },
            { flags: "--host", arg: "<host>", description: "Bind address (default: 0.0.0.0)" },
            { flags: "--data-dir", arg: "<dir>", description: "Directory for SQLite session DBs & local assets (default: ./prozen-relay-data)" },
            { flags: "--token, --host-secret", arg: "<sec>", description: "Required host admin secret (min 16 chars; or PROZEN_HOST_SECRET)" },
            { flags: "--host-email", arg: "<email>", description: "Host email granted 'host' role via OIDC/Access/Proxy" },
          ],
        },
        {
          title: "S3-Compatible Object Storage (optional)",
          kind: "options",
          items: [
            { flags: "--s3-endpoint", arg: "<url>", description: "S3 endpoint (AWS S3, Backblaze B2, Tigris, R2, MinIO, DO Spaces)" },
            { flags: "--s3-bucket", arg: "<name>", description: "Private S3 bucket name for Pass-1 assets" },
            { flags: "--s3-region", arg: "<region>", description: "S3 signing region (default: us-east-1)" },
            { flags: "--s3-access-key", arg: "<id>", description: "S3 Access Key ID (or PROZEN_S3_ACCESS_KEY_ID / AWS_ACCESS_KEY_ID)" },
            { flags: "--s3-secret-key", arg: "<sec>", description: "S3 Secret Access Key (or PROZEN_S3_SECRET_ACCESS_KEY)" },
            { flags: "--s3-prefix", arg: "<prefix>", description: "Optional object key prefix inside the bucket" },
            { flags: "--s3-virtual-host", description: "Use virtual-host-style S3 URLs instead of path-style" },
          ],
        },
        {
          title: "Authentication (optional; defaults to capability tokens)",
          kind: "options",
          items: [
            { flags: "--oidc-issuer", arg: "<url>", description: "OIDC JWT issuer URL (Auth0, Keycloak, Authentik, Okta)" },
            { flags: "--oidc-jwks-uri", arg: "<url>", description: "OIDC RS256 JWKS endpoint URL" },
            { flags: "--oidc-aud", arg: "<aud>", description: "Expected OIDC JWT audience claim" },
            { flags: "--oidc-header", arg: "<header>", description: "Custom HTTP header carrying the OIDC JWT" },
            { flags: "--oidc-cookie", arg: "<name>", description: "Optional cookie name carrying the OIDC JWT" },
            { flags: "--cf-team-domain", arg: "<dom>", description: "Cloudflare Access team domain (<team>.cloudflareaccess.com)" },
            { flags: "--cf-aud", arg: "<aud>", description: "Cloudflare Access Application AUD tag" },
            { flags: "--trusted-email-header", arg: "<hdr>", description: "Verified email header from locked-down proxy (e.g. Remote-Email)" },
            { flags: "--trusted-name-header", arg: "<hdr>", description: "Optional display name header from proxy (e.g. Remote-Name)" },
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen relay serve --port 8787 --data-dir /var/lib/prozen --token \"$PROZEN_HOST_SECRET\"",
        "prozen relay serve --s3-endpoint https://s3.us-west-004.backblazeb2.com --s3-bucket my-prozen ...",
      ],
    },

    "relay deploy": {
      title: "prozen relay deploy",
      summary: "Deploy the embedded Prozen Relay Worker + SQLite Durable Objects + private R2 bucket to Cloudflare",
      usage: ["prozen relay deploy [cloudflare] [options]"],
      notes: [
        "Settings (domain, --no-workers-dev, Zero Trust Access tags, Service Token) are saved in ~/.config/prozen/relay.json and preserved across future upgrade deploys.",
      ],
      sections: [
        {
          title: "Providers",
          kind: "commands",
          items: [
            { name: "cloudflare", description: "Cloudflare Workers + SQLite Durable Objects + R2 (default)" },
          ],
        },
        {
          title: "Worker & Domain",
          kind: "options",
          items: [
            { flags: "--name, --worker-name", arg: "<name>", description: "Cloudflare Worker name (default: prozen-relay)" },
            { flags: "--bucket", arg: "<name>", description: "Private R2 bucket name (default: prozen-relay-assets)" },
            { flags: "--domain", arg: "<host>", description: "Attach Custom Domain (e.g. prozen.yourdomain.com)" },
            { flags: "--no-workers-dev", description: "Disable the unprotected *.workers.dev route" },
            { flags: "--workers-dev", description: "Re-enable the *.workers.dev route" },
            { flags: "--host-email", arg: "<email>", description: "Host email for browser login & edit attribution" },
            { flags: "--token", arg: "<secret>", description: "Explicit PROZEN_HOST_SECRET (auto-generated if omitted)" },
          ],
        },
        {
          title: "Cloudflare Zero Trust Access & OIDC",
          kind: "options",
          items: [
            { flags: "--cf-team-domain", arg: "<dom>", description: "Zero Trust team domain (<team>.cloudflareaccess.com)" },
            { flags: "--cf-aud", arg: "<aud>", description: "Access Application Audience (AUD) tag" },
            { flags: "--cf-client-id", arg: "<id>", description: "Service Token Client ID (saved to relay.json)" },
            { flags: "--cf-client-secret", arg: "<sec>", description: "Service Token Client Secret (saved to relay.json)" },
            { flags: "--oidc-issuer", arg: "<url>", description: "Generic OIDC issuer URL (alternative to Cloudflare Access)" },
            { flags: "--oidc-jwks-uri", arg: "<url>", description: "Generic OIDC RS256 JWKS URI" },
            { flags: "--oidc-aud", arg: "<aud>", description: "Generic OIDC expected audience" },
          ],
        },
        {
          title: "Advanced",
          kind: "options",
          items: [
            { flags: "--secrets-mode", arg: "<mode>", description: "Secret storage backend: json, env-file, age, exec, or env" },
            { flags: "--secrets-file", arg: "<path>", description: "Custom path for .env or secrets.env.age" },
            { flags: "--age-recipient", arg: "<key|file>", description: "age recipient public key/file when --secrets-mode age" },
            { flags: "--age-identity", arg: "<keyfile>", description: "age identity keyfile when --secrets-mode age" },
            { flags: "--secrets-cmd", arg: "<cmd>", description: "Injector command prefix when --secrets-mode exec" },
            { flags: "--skip-bucket", description: "Skip creating the R2 bucket (use on upgrades)" },
            { flags: "--skip-secret", description: "Skip uploading PROZEN_HOST_SECRET (use on upgrades)" },
            { flags: "--cli", arg: "<cmd>", description: "Override Cloudflare CLI command (e.g. 'wrangler' or 'cf')" },
            { flags: "-o, --out-dir", arg: "<dir>", description: "Keep materialized worker bundle in this directory" },
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen relay deploy cloudflare --domain prozen.yourdomain.com --host-email you@yourdomain.com",
        "prozen relay deploy cloudflare --skip-bucket --skip-secret  # upgrade keeping saved settings",
      ],
      footer: "See 'prozen relay reset --help' to wipe data only, 'prozen relay destroy --help' to tear down, or 'prozen relay export --help' to eject files.",
    },

    "relay reset": {
      title: "prozen relay reset",
      summary: "Wipe session histories, branches, comments, and R2/storage assets while keeping Worker, Zero Trust, & config intact",
      usage: ["prozen relay reset [sessionId|document.qmd] [options]"],
      notes: [
        "Runs in safe dry-run mode unless --yes (-y) is passed.",
        "Alias: 'prozen relay purge'. Pass --session to erase a single document's history without touching other sessions or shared assets.",
      ],
      sections: [
        {
          title: "Reset Options",
          kind: "options",
          items: [
            { flags: "-y, --yes", description: "Confirm and permanently wipe session histories & stored assets" },
            { flags: "--session", arg: "<id|file>", description: "Purge only one specific session (keeps shared R2 blobs & other sessions)" },
            { flags: "--keep-local", description: "Keep local ~/.config/prozen/published.json records intact" },
          ],
        },
        {
          title: "Relay Connection",
          kind: "options",
          items: [...RELAY_CONNECTION_OPTIONS, HELP_FLAG],
        },
      ],
      examples: [
        "prozen relay reset                            # dry-run preview of full reset",
        "prozen relay reset --yes                      # wipe all sessions & R2 assets; keep Worker",
        "prozen relay reset --session paper.qmd --yes  # purge one session's history only",
      ],
    },

    "relay destroy": {
      title: "prozen relay destroy",
      summary: "Purge R2 objects, delete the Cloudflare Worker & R2 bucket, and clear local config",
      usage: ["prozen relay destroy [cloudflare] [options]"],
      notes: ["Runs in safe dry-run mode unless --yes (-y) is passed."],
      sections: [
        {
          title: "Providers",
          kind: "commands",
          items: [
            { name: "cloudflare", description: "Tear down Cloudflare Worker + R2 bucket + local config (default)" },
          ],
        },
        {
          title: "Teardown Options",
          kind: "options",
          items: [
            { flags: "-y, --yes", description: "Confirm and execute destructive teardown" },
            { flags: "--name, --worker-name", arg: "<name>", description: "Worker name to delete (default: saved or prozen-relay)" },
            { flags: "--bucket", arg: "<name>", description: "R2 bucket name to purge & delete (default: saved or prozen-relay-assets)" },
            { flags: "--keep-bucket", description: "Delete the Worker (stop serving) but keep the R2 bucket" },
            { flags: "--keep-config", description: "Keep ~/.config/prozen/relay.json and published.json intact" },
            { flags: "--cli", arg: "<cmd>", description: "Override Cloudflare CLI command (default: auto-detect wrangler)" },
          ],
        },
        {
          title: "Relay Connection (for remote R2 purge)",
          kind: "options",
          items: [...RELAY_CONNECTION_OPTIONS, HELP_FLAG],
        },
      ],
      examples: [
        "prozen relay destroy cloudflare                # dry-run preview",
        "prozen relay destroy cloudflare --yes          # full teardown",
        "prozen relay destroy cloudflare --yes --keep-bucket",
      ],
    },

    "relay export": {
      title: "prozen relay export",
      summary: "Export standalone relay deployment files without deploying immediately",
      usage: ["prozen relay export <cloudflare|docker> [options]"],
      sections: [
        {
          title: "Providers",
          kind: "commands",
          items: [
            { name: "cloudflare", description: "Export worker.mjs, worker-assets.mjs, and wrangler.toml" },
            { name: "docker", description: "Export Dockerfile, docker-compose.yml, Caddyfile, and .env.example" },
          ],
        },
        {
          title: "Common Options",
          kind: "options",
          items: [
            { flags: "-o, --out-dir", arg: "<dir>", description: "Output directory (default: ./prozen-relay-cf or ./prozen-relay-docker)" },
            { flags: "--domain", arg: "<host>", description: "Custom domain for wrangler.toml or Caddyfile" },
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen relay export cloudflare --out-dir ./my-relay --domain prozen.yourdomain.com",
        "prozen relay export docker --out-dir ./relay-docker --domain prozen.yourdomain.com",
      ],
      footer: "Run 'prozen relay export <cloudflare|docker> --help' for provider-specific options.",
    },

    "relay export cloudflare": {
      title: "prozen relay export cloudflare",
      summary: "Export a standalone Cloudflare Worker bundle (worker.mjs, worker-assets.mjs, wrangler.toml)",
      usage: ["prozen relay export cloudflare [options]"],
      sections: [
        {
          title: "Options",
          kind: "options",
          items: [
            { flags: "-o, --out-dir", arg: "<dir>", description: "Output directory (default: ./prozen-relay-cf)" },
            { flags: "--name, --worker-name", arg: "<name>", description: "Cloudflare Worker name (default: prozen-relay)" },
            { flags: "--bucket", arg: "<name>", description: "Private R2 bucket name (default: prozen-relay-assets)" },
            { flags: "--domain", arg: "<host>", description: "Custom Domain route in wrangler.toml" },
            { flags: "--no-workers-dev", description: "Set workers_dev = false in wrangler.toml" },
            { flags: "--workers-dev", description: "Keep workers_dev enabled" },
            { flags: "--host-email", arg: "<email>", description: "Set PROZEN_HOST_EMAIL in [vars]" },
            { flags: "--cf-team-domain", arg: "<dom>", description: "Set CF_ACCESS_TEAM_DOMAIN in [vars]" },
            { flags: "--cf-aud", arg: "<aud>", description: "Set CF_ACCESS_AUD in [vars]" },
            { flags: "--oidc-issuer", arg: "<url>", description: "Set PROZEN_OIDC_ISSUER in [vars]" },
            { flags: "--oidc-jwks-uri", arg: "<url>", description: "Set PROZEN_OIDC_JWKS_URI in [vars]" },
            { flags: "--oidc-aud", arg: "<aud>", description: "Set PROZEN_OIDC_AUD in [vars]" },
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen relay export cloudflare --out-dir ./my-relay --domain prozen.yourdomain.com --no-workers-dev",
      ],
    },

    "relay export docker": {
      title: "prozen relay export docker",
      summary: "Export a self-hosted Docker + Caddy bundle running 'prozen relay serve'",
      usage: ["prozen relay export docker [options]"],
      sections: [
        {
          title: "Options",
          kind: "options",
          items: [
            { flags: "-o, --out-dir", arg: "<dir>", description: "Output directory (default: ./prozen-relay-docker)" },
            { flags: "--domain", arg: "<host>", description: "Public domain written to Caddyfile (default: prozen.example.com)" },
            { flags: "-p, --port", arg: "<port>", description: "Internal relay container port (default: 8787)" },
            HELP_FLAG,
          ],
        },
      ],
      examples: [
        "prozen relay export docker --out-dir ./prozen-relay-docker --domain prozen.yourdomain.com",
      ],
    },

    completion: {
      title: "prozen completion",
      summary: "Generate dynamic shell completion script for bash, zsh, fish, or powershell",
      usage: ["prozen completion <bash|zsh|fish|powershell>"],
      notes: [
        "Completions dynamically resolve subcommands, flags, enum values, .qmd files, and published session IDs from ~/.config/prozen/published.json.",
      ],
      sections: [
        {
          title: "Shells",
          kind: "commands",
          items: [
            { name: "bash", description: "Generate Bash completion script" },
            { name: "zsh", description: "Generate Zsh completion script" },
            { name: "fish", description: "Generate Fish completion script" },
            { name: "powershell", description: "Generate PowerShell completion script" },
          ],
        },
        {
          title: "Options",
          kind: "options",
          items: [HELP_FLAG],
        },
      ],
      examples: [
        "eval \"$(prozen completion bash)\"                     # add to ~/.bashrc",
        "eval \"$(prozen completion zsh)\"                      # add to ~/.zshrc",
        "prozen completion fish | source                      # or save to ~/.config/fish/completions/prozen.fish",
        "prozen completion powershell | Out-String | Invoke-Expression",
      ],
    },
  };
}

export const HELP_PATH_ALIASES: Record<string, string> = {
  list: "ls",
  completions: "completion",
  "relay deploy cloudflare": "relay deploy",
  "relay destroy cloudflare": "relay destroy",
  "relay purge": "relay reset",
};

export function getHelpPages(defaultPort = 4343): Record<string, HelpPage> {
  return buildHelpPages(defaultPort);
}

export function resolveHelpKey(commandPath: string[]): string | null {
  const normalized = commandPath
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p && !p.startsWith("-"));
  const rawKey = normalized.join(" ");
  const key = HELP_PATH_ALIASES[rawKey] ?? rawKey;
  const pages = buildHelpPages(4343);
  return key in pages ? key : null;
}

export function renderHelp(commandPath: string[] = [], options: HelpRenderOptions = {}): string {
  const defaultPort = options.defaultPort ?? 4343;
  const pages = buildHelpPages(defaultPort);
  const key = resolveHelpKey(commandPath);
  if (key === null) {
    throw new Error(
      `Unknown help topic "${commandPath.join(" ")}". Run 'prozen --help' to list available commands.`,
    );
  }
  const useColor = options.color ?? shouldUseColor();
  const palette = makePalette(useColor);
  return renderPage(pages[key]!, palette, key === "" ? options.version : undefined);
}
