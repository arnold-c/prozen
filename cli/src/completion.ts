import { basename } from "node:path";
import {
  HELP_PATH_ALIASES,
  type HelpCommandItem,
  type HelpOptionItem,
  type HelpPage,
  getHelpPages,
} from "./help.ts";
import { readPublishedRegistry } from "./relay-client.ts";

export type CompletionShell = "bash" | "zsh" | "fish" | "powershell";
export type CompletionDirective = "none" | "qmd" | "html" | "file" | "dir";

export interface CompletionCandidate {
  value: string;
  description?: string;
}

export interface CompletionResult {
  candidates: CompletionCandidate[];
  directive: CompletionDirective;
}

export interface CompleteOptions {
  /** Override config dir for reading `~/.config/prozen/published.json` (used in tests) */
  configDir?: string;
}

type ValueKind =
  | "none"
  | "string"
  | "qmd"
  | "html"
  | "file"
  | "dir"
  | "session"
  | "session-or-qmd"
  | "enum";

interface OptionDef {
  flags: string[];
  takesValue: boolean;
  optionalValue: boolean;
  repeatable: boolean;
  valueKind: ValueKind;
  enumValues?: CompletionCandidate[];
  description: string;
}

interface CommandSchema {
  key: string;
  subcommands: CompletionCandidate[];
  options: OptionDef[];
  optionsByFlag: Map<string, OptionDef>;
  positionalKind: "none" | "qmd" | "session-or-qmd";
}

export const SUPPORTED_SHELLS: readonly CompletionShell[] = [
  "bash",
  "zsh",
  "fish",
  "powershell",
] as const;

const REPEATABLE_FLAGS = new Set([
  "-H",
  "--header",
  "--grant",
  "--reset-grant",
  "--add-editor",
  "--add-editors",
  "--add-commenter",
  "--add-commenters",
  "--add-viewer",
  "--add-viewers",
  "--remove",
  "--remove-collaborator",
  "-r",
  "--recipient",
  "--age-recipient",
]);

const ENUM_FLAG_VALUES: Record<string, CompletionCandidate[]> = {
  "--cache-loc": [
    { value: "tmp", description: "Store Pass-1 cache in OS temp directory (default)" },
    { value: "adjacent", description: "Store Pass-1 _files/ cache adjacent to document" },
  ],
  "--commenter-level": [
    { value: "own", description: "Create, reply, and resolve/delete own comments (default)" },
    { value: "resolve", description: "Own actions plus resolve/reopen any thread" },
    { value: "moderate", description: "Resolve plus delete any comment thread" },
    { value: "none", description: "Read-only comments" },
  ],
  "--commenter-branches": [
    { value: "main", description: "Main branch only" },
    { value: "all", description: "All branches" },
  ],
  "--viewer-branches": [
    { value: "main", description: "Main branch only" },
    { value: "all", description: "All branches" },
  ],
  "--secrets-mode": [
    { value: "json", description: "Store secrets inside relay.json (mode 0600)" },
    { value: "env-file", description: "Store secrets in ~/.config/prozen/.env" },
    { value: "age", description: "Encrypt secrets with age into secrets.env.age" },
    { value: "exec", description: "Auto-inject via password-manager CLI wrapper" },
    { value: "env", description: "Read secrets purely from environment variables" },
  ],
  "--expires": [
    { value: "24h", description: "Expire in 24 hours" },
    { value: "7d", description: "Expire in 7 days" },
    { value: "14d", description: "Expire in 14 days" },
    { value: "30d", description: "Expire in 30 days" },
    { value: "never", description: "Do not expire" },
  ],
  "--provider": [
    { value: "cloudflare", description: "Cloudflare Workers + Durable Objects + R2" },
    { value: "docker", description: "Self-hosted Docker + Caddy bundle" },
    { value: "self-hosted", description: "Self-hosted relay label" },
  ],
};

const FILE_FLAGS = new Set([
  "--quarto-bin",
  "--file",
  "--env-file",
  "--secrets-file",
  "-i",
  "--identity",
  "--age-identity",
  "-r",
  "--recipient",
  "--age-recipient",
]);

const DIR_FLAGS = new Set(["--data-dir", "--out-dir", "--reuse-site"]);

const RELAY_SECRETS_ACTIONS: CompletionCandidate[] = [
  { value: "status", description: "Show current relay secrets configuration" },
  { value: "init", description: "Configure relay secrets backend before initial deploy" },
  { value: "migrate", description: "Migrate existing plaintext secrets to a new backend" },
];

const RELAY_SECRETS_BACKENDS: CompletionCandidate[] = [
  { value: "env-file", description: "Store secrets in ~/.config/prozen/.env (mode 0600)" },
  { value: "age", description: "Encrypt secrets with age into ~/.config/prozen/secrets.env.age" },
  { value: "pass-cli", description: "Generate pass:// template & auto-inject via Proton Pass" },
  { value: "exec", description: "Auto-inject via any password-manager CLI wrapper" },
  { value: "env", description: "Read purely from environment variables" },
  { value: "json", description: "Store secrets inside ~/.config/prozen/relay.json (mode 0600)" },
];

const SESSION_OR_QMD_COMMANDS = new Set([
  "update",
  "ls",
  "pull",
  "log",
  "access",
  "revoke",
  "restore",
  "relay reset",
]);

const QMD_ONLY_COMMANDS = new Set(["", "publish"]);

function parseFlagList(rawFlags: string): string[] {
  return rawFlags
    .split(/[,/]/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith("-"));
}

function inferOptionValueKind(cmdKey: string, flags: string[], arg?: string): {
  takesValue: boolean;
  optionalValue: boolean;
  valueKind: ValueKind;
  enumValues?: CompletionCandidate[];
} {
  if (!arg) {
    return { takesValue: false, optionalValue: false, valueKind: "none" };
  }
  const optionalValue = arg.startsWith("[") && arg.endsWith("]");

  for (const f of flags) {
    if (f === "--reuse-html") {
      return { takesValue: true, optionalValue: true, valueKind: "html" };
    }
    if (f === "--session") {
      return {
        takesValue: true,
        optionalValue,
        valueKind: cmdKey === "relay reset" ? "session-or-qmd" : "session",
      };
    }
    if (f in ENUM_FLAG_VALUES) {
      return {
        takesValue: true,
        optionalValue,
        valueKind: "enum",
        enumValues: ENUM_FLAG_VALUES[f],
      };
    }
    if (DIR_FLAGS.has(f) || (f === "-o" && (cmdKey === "relay deploy" || cmdKey.startsWith("relay export")))) {
      return { takesValue: true, optionalValue, valueKind: "dir" };
    }
    if (FILE_FLAGS.has(f)) {
      return { takesValue: true, optionalValue, valueKind: "file" };
    }
  }

  return { takesValue: true, optionalValue, valueKind: "string" };
}

function buildSchemaMap(): Map<string, CommandSchema> {
  const pages = getHelpPages();
  const map = new Map<string, CommandSchema>();

  for (const [key, page] of Object.entries(pages)) {
    const subcommands: CompletionCandidate[] = [];
    const options: OptionDef[] = [];
    const optionsByFlag = new Map<string, OptionDef>();

    for (const section of page.sections) {
      if (section.kind === "commands") {
        // `relay secrets` lists backends in its commands section, handled specially
        if (key === "relay secrets") continue;
        for (const item of section.items as HelpCommandItem[]) {
          subcommands.push({ value: item.name, description: item.description });
        }
      } else {
        for (const item of section.items as HelpOptionItem[]) {
          const flags = parseFlagList(item.flags);
          if (flags.length === 0) continue;
          const inferred = inferOptionValueKind(key, flags, item.arg);
          const def: OptionDef = {
            flags,
            takesValue: inferred.takesValue,
            optionalValue: inferred.optionalValue,
            repeatable: flags.some((f) => REPEATABLE_FLAGS.has(f)),
            valueKind: inferred.valueKind,
            enumValues: inferred.enumValues,
            description: item.description,
          };
          options.push(def);
          for (const f of flags) {
            optionsByFlag.set(f, def);
          }
        }
      }
    }

    const positionalKind: CommandSchema["positionalKind"] = SESSION_OR_QMD_COMMANDS.has(key)
      ? "session-or-qmd"
      : QMD_ONLY_COMMANDS.has(key)
        ? "qmd"
        : "none";

    map.set(key, {
      key,
      subcommands,
      options,
      optionsByFlag,
      positionalKind,
    });
  }

  return map;
}

let cachedSchemaMap: Map<string, CommandSchema> | null = null;
function getSchemaMap(): Map<string, CommandSchema> {
  if (!cachedSchemaMap) {
    cachedSchemaMap = buildSchemaMap();
  }
  return cachedSchemaMap;
}

function sanitizeDescription(desc?: string): string {
  if (!desc) return "";
  return desc.replace(/[\t\r\n]+/g, " ").trim();
}

function filterCandidates(
  candidates: CompletionCandidate[],
  prefix: string,
): CompletionCandidate[] {
  const seen = new Set<string>();
  const out: CompletionCandidate[] = [];
  for (const c of candidates) {
    if (!c.value.startsWith(prefix)) continue;
    if (seen.has(c.value)) continue;
    seen.add(c.value);
    out.push(c);
  }
  return out;
}

function getPublishedSessionCandidates(configDir?: string): CompletionCandidate[] {
  try {
    const reg = readPublishedRegistry(configDir);
    const entries = Object.values(reg.sessions ?? {});
    entries.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    return entries.map((entry) => {
      const fileLabel = entry.rootFile ? basename(entry.rootFile) : "";
      const parts = [entry.title, fileLabel].filter(Boolean);
      const description =
        parts.length > 0 ? `${parts.join(" · ")} (published session)` : "Published session";
      return { value: entry.sessionId, description };
    });
  } catch {
    return [];
  }
}

function completeOptionValue(
  opt: OptionDef,
  prefix: string,
  configDir?: string,
): CompletionResult {
  switch (opt.valueKind) {
    case "enum":
      return {
        candidates: filterCandidates(opt.enumValues ?? [], prefix),
        directive: "none",
      };
    case "session":
      return {
        candidates: filterCandidates(getPublishedSessionCandidates(configDir), prefix),
        directive: "none",
      };
    case "session-or-qmd":
      return {
        candidates: filterCandidates(getPublishedSessionCandidates(configDir), prefix),
        directive: "qmd",
      };
    case "qmd":
      return { candidates: [], directive: "qmd" };
    case "html":
      return { candidates: [], directive: "html" };
    case "file":
      return { candidates: [], directive: "file" };
    case "dir":
      return { candidates: [], directive: "dir" };
    default:
      return { candidates: [], directive: "none" };
  }
}

function completeFlags(
  schema: CommandSchema,
  usedOptions: Set<OptionDef>,
  prefix: string,
): CompletionCandidate[] {
  const longOnly = prefix.startsWith("--");
  const candidates: CompletionCandidate[] = [];

  for (const opt of schema.options) {
    if (!opt.repeatable && usedOptions.has(opt)) continue;
    for (const flag of opt.flags) {
      if (longOnly && !flag.startsWith("--")) continue;
      // When user hasn't typed `-`, prefer canonical long flags to keep suggestions clean
      if (!prefix && !flag.startsWith("--")) continue;
      candidates.push({ value: flag, description: opt.description });
    }
  }

  return filterCandidates(candidates, prefix);
}

function completeHelpTopic(
  topicTokens: string[],
  current: string,
  schemas: Map<string, CommandSchema>,
): CompletionResult {
  const normalized = topicTokens.map((t) => t.trim().toLowerCase()).filter(Boolean);
  const rawKey = normalized.join(" ");
  const canonicalKey = HELP_PATH_ALIASES[rawKey] ?? rawKey;

  if (canonicalKey === "") {
    const root = schemas.get("");
    const candidates = (root?.subcommands ?? []).filter((c) => c.value !== "help");
    return { candidates: filterCandidates(candidates, current), directive: "none" };
  }

  const pageSchema = schemas.get(canonicalKey);
  if (!pageSchema) {
    return { candidates: [], directive: "none" };
  }

  return {
    candidates: filterCandidates(pageSchema.subcommands, current),
    directive: "none",
  };
}

function resolveChildCommandKey(
  currentKey: string,
  token: string,
  schemas: Map<string, CommandSchema>,
): string | null {
  const lower = token.toLowerCase();
  const rawCandidate = currentKey ? `${currentKey} ${lower}` : lower;
  const canonical = HELP_PATH_ALIASES[rawCandidate] ?? rawCandidate;
  if (canonical !== currentKey && schemas.has(canonical)) {
    return canonical;
  }
  return null;
}

/**
 * Compute completion candidates and file-fallback directive for a Prozen CLI invocation.
 *
 * `words` contains every token AFTER `prozen`, where the last element is the current
 * partial word being completed (empty string `""` when completing after trailing space).
 */
export function completeCommandLine(
  words: string[],
  options: CompleteOptions = {},
): CompletionResult {
  const schemas = getSchemaMap();
  const safeWords = words.length > 0 ? words : [""];
  const prevWords = safeWords.slice(0, -1);
  const current = safeWords[safeWords.length - 1] ?? "";

  // After `--`, remaining args are passed directly to `quarto render`
  if (prevWords.includes("--")) {
    return { candidates: [], directive: "file" };
  }

  let cmdKey = "";
  let inHelpMode = false;
  const helpTopics: string[] = [];
  let relaySecretsAction: string | null = null;
  let relaySecretsBackend: string | null = null;
  const positionals: string[] = [];
  const usedOptions = new Set<OptionDef>();
  let expectingFlagValue: OptionDef | null = null;

  for (const tok of prevWords) {
    const activeSchema = schemas.get(cmdKey) ?? schemas.get("")!;

    if (expectingFlagValue) {
      if (expectingFlagValue.optionalValue && tok.startsWith("-")) {
        expectingFlagValue = null;
      } else {
        expectingFlagValue = null;
        continue;
      }
    }

    if (inHelpMode) {
      if (!tok.startsWith("-")) {
        helpTopics.push(tok);
      }
      continue;
    }

    if (tok.startsWith("-")) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 0) {
        const flagPart = tok.slice(0, eqIdx);
        const def = activeSchema.optionsByFlag.get(flagPart);
        if (def) usedOptions.add(def);
        continue;
      }
      const def = activeSchema.optionsByFlag.get(tok);
      if (def) {
        usedOptions.add(def);
        if (def.takesValue) {
          expectingFlagValue = def;
        }
      }
      continue;
    }

    // Special handling for `prozen help ...`
    if (cmdKey === "" && tok.toLowerCase() === "help" && positionals.length === 0) {
      inHelpMode = true;
      continue;
    }

    // Special handling for `prozen relay secrets <status|init|migrate> <backend>`
    if (cmdKey === "relay secrets") {
      if (!relaySecretsAction) {
        relaySecretsAction = tok.toLowerCase();
        continue;
      }
      if (
        (relaySecretsAction === "init" || relaySecretsAction === "migrate") &&
        !relaySecretsBackend
      ) {
        relaySecretsBackend = tok.toLowerCase();
        continue;
      }
      positionals.push(tok);
      continue;
    }

    // Descend into a nested subcommand if no positional has been consumed yet
    if (positionals.length === 0) {
      const childKey = resolveChildCommandKey(cmdKey, tok, schemas);
      if (childKey !== null) {
        cmdKey = childKey;
        continue;
      }
    }

    positionals.push(tok);
  }

  if (inHelpMode) {
    if (current.startsWith("-")) {
      return { candidates: [], directive: "none" };
    }
    return completeHelpTopic(helpTopics, current, schemas);
  }

  const schema = schemas.get(cmdKey) ?? schemas.get("")!;

  // Case 1: Completing value for the previous flag
  if (expectingFlagValue && !(expectingFlagValue.optionalValue && current.startsWith("-"))) {
    return completeOptionValue(expectingFlagValue, current, options.configDir);
  }

  // Case 2: Inline `--flag=value` completion
  if (current.startsWith("-") && current.includes("=")) {
    const eqIdx = current.indexOf("=");
    const flagPart = current.slice(0, eqIdx);
    const valPart = current.slice(eqIdx + 1);
    const def = schema.optionsByFlag.get(flagPart);
    if (!def || !def.takesValue) {
      return { candidates: [], directive: "none" };
    }
    const inner = completeOptionValue(def, valPart, options.configDir);
    return {
      candidates: inner.candidates.map((c) => ({
        value: `${flagPart}=${c.value}`,
        description: c.description,
      })),
      directive: inner.directive,
    };
  }

  // Case 3: Completing a flag (`-` or `--...`)
  if (current.startsWith("-")) {
    return {
      candidates: completeFlags(schema, usedOptions, current),
      directive: "none",
    };
  }

  // Case 4: `relay secrets` sub-actions and backends
  if (cmdKey === "relay secrets") {
    if (!relaySecretsAction) {
      return {
        candidates: filterCandidates(RELAY_SECRETS_ACTIONS, current),
        directive: "none",
      };
    }
    if (
      (relaySecretsAction === "init" || relaySecretsAction === "migrate") &&
      !relaySecretsBackend
    ) {
      return {
        candidates: filterCandidates(RELAY_SECRETS_BACKENDS, current),
        directive: "none",
      };
    }
    return {
      candidates: completeFlags(schema, usedOptions, current),
      directive: "none",
    };
  }

  // Case 5: Subcommands + positional targets
  if (positionals.length === 0) {
    if (cmdKey === "") {
      return {
        candidates: filterCandidates(schema.subcommands, current),
        directive: "qmd",
      };
    }

    if (schema.subcommands.length > 0) {
      return {
        candidates: filterCandidates(schema.subcommands, current),
        directive: "none",
      };
    }

    if (schema.positionalKind === "qmd") {
      return { candidates: [], directive: "qmd" };
    }

    if (schema.positionalKind === "session-or-qmd") {
      return {
        candidates: filterCandidates(getPublishedSessionCandidates(options.configDir), current),
        directive: "qmd",
      };
    }
  }

  // Case 6: Positionals satisfied (or command takes none) -> surface available flags
  return {
    candidates: completeFlags(schema, usedOptions, current),
    directive: "none",
  };
}

/**
 * Format completion result into the line-oriented protocol consumed by shell shims:
 *   `<value>\t<description>` (one per candidate)
 *   `:<directive>`           (final line)
 */
export function formatCompletionOutput(
  result: CompletionResult,
  options: { includeDescriptions?: boolean } = {},
): string {
  const includeDesc = options.includeDescriptions ?? true;
  const lines: string[] = [];
  for (const c of result.candidates) {
    const desc = includeDesc ? sanitizeDescription(c.description) : "";
    lines.push(desc ? `${c.value}\t${desc}` : c.value);
  }
  lines.push(`:${result.directive}`);
  return lines.join("\n");
}

export function isSupportedShell(value: string): value is CompletionShell {
  return (SUPPORTED_SHELLS as readonly string[]).includes(value);
}

/**
 * Generate the dynamic shell completion script for bash, zsh, fish, or powershell.
 */
export function generateCompletionScript(shell: CompletionShell): string {
  switch (shell) {
    case "bash":
      return `# prozen bash completion
# Enable for current session: eval "$(prozen completion bash)"
# Persist in ~/.bashrc:       eval "$(prozen completion bash)"

_prozen_completions() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  local -a words=("\${COMP_WORDS[@]:1:COMP_CWORD}")
  local output
  output="$(prozen __complete --shell bash -- "\${words[@]}" 2>/dev/null)" || return 0

  local directive=":none"
  local -a candidates=()
  local line
  while IFS= read -r line; do
    if [[ "$line" == :* ]]; then
      directive="$line"
    elif [[ -n "$line" ]]; then
      candidates+=("\${line%%$'\\t'*}")
    fi
  done <<< "$output"

  COMPREPLY=()
  if (( \${#candidates[@]} > 0 )); then
    local IFS=$'\\n'
    COMPREPLY=( $(compgen -W "\${candidates[*]}" -- "$cur") )
  fi

  case "$directive" in
    :qmd)
      compopt -o filenames 2>/dev/null
      local -a paths=()
      while IFS= read -r line; do
        paths+=("$line")
      done < <(compgen -f -X '!*.qmd' -- "$cur"; compgen -d -- "$cur")
      COMPREPLY+=("\${paths[@]}")
      ;;
    :html)
      compopt -o filenames 2>/dev/null
      local -a paths=()
      while IFS= read -r line; do
        paths+=("$line")
      done < <(compgen -f -X '!*.html' -- "$cur"; compgen -d -- "$cur")
      COMPREPLY+=("\${paths[@]}")
      ;;
    :file)
      compopt -o filenames 2>/dev/null
      local -a paths=()
      while IFS= read -r line; do
        paths+=("$line")
      done < <(compgen -f -- "$cur")
      COMPREPLY+=("\${paths[@]}")
      ;;
    :dir)
      compopt -o filenames 2>/dev/null
      local -a paths=()
      while IFS= read -r line; do
        paths+=("$line")
      done < <(compgen -d -- "$cur")
      COMPREPLY+=("\${paths[@]}")
      ;;
  esac
}

complete -F _prozen_completions prozen
`;

    case "zsh":
      return `#compdef prozen
# prozen zsh completion
# Enable for current session: eval "$(prozen completion zsh)"
# Or save as _prozen in a directory on your $fpath.

_prozen() {
  local -a words_after
  words_after=("\${words[@]:1:$((CURRENT - 1))}")
  local output
  output="$(prozen __complete --shell zsh -- "\${words_after[@]}" 2>/dev/null)" || return 0

  local directive=":none"
  local -a described=()
  local -a plain=()
  local line val desc
  for line in \${(f)output}; do
    if [[ "$line" == :* ]]; then
      directive="$line"
    elif [[ -n "$line" ]]; then
      if [[ "$line" == *$'\\t'* ]]; then
        val="\${line%%$'\\t'*}"
        desc="\${line#*$'\\t'}"
        val="\${val//:/\\\\:}"
        described+=("\${val}:\${desc}")
      else
        plain+=("$line")
      fi
    fi
  done

  local ret=1
  if (( \${#described[@]} > 0 )); then
    _describe -t candidates 'prozen' described && ret=0
  fi
  if (( \${#plain[@]} > 0 )); then
    compadd -a plain && ret=0
  fi

  case "$directive" in
    :qmd)
      _files -g '*.qmd(-.)' && ret=0
      ;;
    :html)
      _files -g '*.html(-.)' && ret=0
      ;;
    :file)
      _files && ret=0
      ;;
    :dir)
      _files -/ && ret=0
      ;;
  esac
  return $ret
}

if [ "$funcstack[1]" = "_prozen" ]; then
  _prozen "$@"
else
  compdef _prozen prozen
fi
`;

    case "fish":
      return `# prozen fish completion
# Enable for current session: prozen completion fish | source
# Persist:                    prozen completion fish > ~/.config/fish/completions/prozen.fish

function __prozen_complete
  set -l tokens (commandline -opc)
  set -l cur (commandline -ct)
  set -l args $tokens[2..-1] $cur
  set -l lines (prozen __complete --shell fish -- $args 2>/dev/null)
  set -l directive ":none"

  for line in $lines
    if string match -q ':*' -- "$line"
      set directive "$line"
    else if test -n "$line"
      printf '%s\\n' "$line"
    end
  end

  switch $directive
    case ':qmd'
      __fish_complete_suffix .qmd
    case ':html'
      __fish_complete_suffix .html
    case ':file'
      __fish_complete_path "$cur"
    case ':dir'
      __fish_complete_directories "$cur"
  end
end

complete -c prozen -f -a '(__prozen_complete)'
`;

    case "powershell":
      return `# prozen PowerShell completion
# Enable for current session: prozen completion powershell | Out-String | Invoke-Expression

Register-ArgumentCompleter -Native -CommandName prozen -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)

  $tokens = @()
  $elements = $commandAst.CommandElements
  for ($i = 1; $i -lt $elements.Count; $i++) {
    $tokens += $elements[$i].Extent.Text
  }
  if ($wordToComplete -eq '' -or ($tokens.Count -eq 0) -or ($tokens[-1] -ne $wordToComplete)) {
    $tokens += $wordToComplete
  }

  $lines = & prozen __complete --shell powershell -- @tokens 2>$null
  if (-not $lines) { return }

  $directive = ':none'
  $results = [System.Collections.Generic.List[System.Management.Automation.CompletionResult]]::new()

  foreach ($line in $lines) {
    if ($line.StartsWith(':')) {
      $directive = $line
      continue
    }
    if ([string]::IsNullOrEmpty($line)) { continue }
    $parts = $line -split "\`t", 2
    $val = $parts[0]
    $desc = if ($parts.Count -gt 1 -and $parts[1]) { $parts[1] } else { $val }
    $results.Add([System.Management.Automation.CompletionResult]::new($val, $val, 'ParameterValue', $desc))
  }

  if ($directive -in @(':qmd', ':html', ':file', ':dir')) {
    $pattern = if ($wordToComplete) { "$wordToComplete*" } else { '*' }
    $items = Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue
    foreach ($item in $items) {
      $include = switch ($directive) {
        ':qmd'  { $item.PSIsContainer -or $item.Extension -eq '.qmd' }
        ':html' { $item.PSIsContainer -or $item.Extension -eq '.html' }
        ':dir'  { $item.PSIsContainer }
        ':file' { $true }
      }
      if ($include) {
        $text = if ($item.PSIsContainer) { "$($item.Name)/" } else { $item.Name }
        $results.Add([System.Management.Automation.CompletionResult]::new($text, $text, 'ProviderItem', $item.FullName))
      }
    }
  }

  $results
}
`;
  }
}

/**
 * CLI handler for `prozen __complete [--shell <shell>] -- <words...>`.
 */
export function runCompleteCommand(argv: string[], options: CompleteOptions = {}): string {
  let shell: CompletionShell | undefined;
  let words: string[] = [];

  const dashDashIdx = argv.indexOf("--");
  const flagPart = dashDashIdx >= 0 ? argv.slice(0, dashDashIdx) : [];
  const wordPart = dashDashIdx >= 0 ? argv.slice(dashDashIdx + 1) : argv;

  for (let i = 0; i < flagPart.length; i++) {
    const arg = flagPart[i]!;
    if (arg === "--shell" && flagPart[i + 1]) {
      const candidate = flagPart[++i]!.toLowerCase();
      if (isSupportedShell(candidate)) shell = candidate;
    }
  }
  words = wordPart;

  const result = completeCommandLine(words, options);
  return formatCompletionOutput(result, {
    includeDescriptions: shell !== "bash",
  });
}
