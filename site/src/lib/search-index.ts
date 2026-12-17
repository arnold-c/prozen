import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BROWSER_AUTOCOMPLETE_TRIGGERS,
  BROWSER_EDITOR_KEYBINDINGS,
  CLI_COMMANDS,
  CLI_ENV_VARS,
  GRANT_RULES,
  NEOVIM_COMMANDS,
  NEOVIM_OPTIONS,
  SHARED_PASS1_OPTIONS,
  SHARED_RELAY_CONNECTION_OPTIONS,
  VSCODE_COMMANDS,
  VSCODE_SETTINGS,
} from "../data/cli-reference";

export type SearchCategory = "Guide" | "Command" | "Flag" | "Env" | "Editor";

export interface SearchEntry {
  id: string;
  title: string;
  section: string;
  page: string;
  url: string;
  category: SearchCategory;
  excerpt: string;
  body: string;
  keywords?: string[];
  mono?: boolean;
}

interface StaticPageConfig {
  file: string;
  url: string;
  page: string;
  keywords?: string[];
}

const STATIC_PAGES: StaticPageConfig[] = [
  {
    file: "index.astro",
    url: "/",
    page: "Walkthrough",
    keywords: ["home", "overview", "quarto", "live preview", "two-pass", "crdt", "website", "book", "projects"],
  },
  {
    file: "demo.astro",
    url: "/demo/",
    page: "Interactive Demo",
    keywords: ["sandbox", "playground", "try", "alice", "bob", "broadcastchannel"],
  },
  {
    file: "install.astro",
    url: "/install/",
    page: "Install",
    keywords: ["download", "setup", "binary", "homebrew", "powershell", "curl"],
  },
  {
    file: "relay.astro",
    url: "/relay/",
    page: "Remote Relay",
    keywords: ["collaboration", "hosting", "self-hosted", "docker", "cloudflare", "roles"],
  },
  {
    file: "relay/cloudflare.astro",
    url: "/relay/cloudflare/",
    page: "Cloudflare Setup",
    keywords: ["workers", "r2", "zero trust", "access", "wrangler", "service token", "aud"],
  },
];

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function unescapeTemplateLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, "\n")
    .replace(/\\t/g, " ")
    .replace(/\\\\/g, "\\")
    .replace(/\\`/g, "`");
}

function stripInlineBackticks(text: string): string {
  return text.replace(/`([^`]+)`/g, "$1");
}

function normalizeWhitespace(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\s+([,.;:!?)\]}])(?![A-Za-z0-9_])/g, "$1")
    .replace(/([(\[{])\s+/g, "$1")
    .trim();
}

function truncateExcerpt(text: string, maxLen = 190): string {
  const clean = normalizeWhitespace(text);
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen);
  const lastSpace = sliced.lastIndexOf(" ");
  return `${(lastSpace > maxLen * 0.6 ? sliced.slice(0, lastSpace) : sliced).replace(/[,;:\s]+$/, "")}…`;
}

function extractFrontmatterStrings(frontmatter: string): Map<string, string> {
  const vars = new Map<string, string>();
  const constRe = /const\s+([A-Za-z0-9_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/gs;
  for (const match of frontmatter.matchAll(constRe)) {
    const name = match[1];
    const value = match[2] ?? match[3] ?? (match[4] !== undefined ? unescapeTemplateLiteral(match[4]) : "");
    if (name && value) {
      vars.set(name, value);
    }
  }
  return vars;
}

function extractComponentText(fragment: string): string {
  let out = fragment;

  // Replace <CopyCommand ... /> with its label and code text
  out = out.replace(/<CopyCommand\b([\s\S]*?)\/>/g, (_m, attrs: string) => {
    const parts: string[] = [];
    const labelMatch = attrs.match(/\blabel=(?:"([^"]*)"|'([^']*)')/);
    if (labelMatch) parts.push(labelMatch[1] ?? labelMatch[2] ?? "");

    const codeTpl = attrs.match(/\bcode=\{`([\s\S]*?)`\}/);
    const codeStr = attrs.match(/\bcode=(?:"([^"]*)"|'([^']*)')/);
    if (codeTpl?.[1]) {
      parts.push(unescapeTemplateLiteral(codeTpl[1]));
    } else if (codeStr) {
      parts.push(codeStr[1] ?? codeStr[2] ?? "");
    }
    return ` ${parts.join(" ")} `;
  });

  // Replace <LiveDemoShowcase ... /> with label + caption
  out = out.replace(/<LiveDemoShowcase\b([\s\S]*?)\/>/g, (_m, attrs: string) => {
    const parts: string[] = [];
    const labelMatch = attrs.match(/\blabel=(?:"([^"]*)"|'([^']*)')/);
    const captionMatch = attrs.match(/\bcaption=(?:"([^"]*)"|'([^']*)')/);
    if (labelMatch) parts.push(labelMatch[1] ?? labelMatch[2] ?? "");
    if (captionMatch) parts.push(captionMatch[1] ?? captionMatch[2] ?? "");
    return ` ${parts.join(" ")} `;
  });

  return out;
}

function htmlToPlainText(fragment: string, vars: Map<string, string>, includeCodeBlocks = true): string {
  let text = fragment;
  // Remove scripts, styles, svgs, buttons, subpage nav pills
  text = text.replace(/<script\b[\s\S]*?<\/script>/gi, " ");
  text = text.replace(/<style\b[\s\S]*?<\/style>/gi, " ");
  text = text.replace(/<svg\b[\s\S]*?<\/svg>/gi, " ");
  text = text.replace(/<nav\b[\s\S]*?<\/nav>/gi, " ");
  text = text.replace(/<button\b[\s\S]*?<\/button>/gi, " ");

  if (includeCodeBlocks) {
    text = extractComponentText(text);
  } else {
    text = text.replace(/<CopyCommand\b[\s\S]*?\/>/g, " ");
    text = text.replace(/<LiveDemoShowcase\b[\s\S]*?\/>/g, " ");
    text = text.replace(/<pre\b[\s\S]*?<\/pre>/gi, " ");
    text = text.replace(/<div class="cmd-block"[\s\S]*?<\/div>\s*<\/div>/gi, " ");
  }

  // Expand JSX string literals: {" "}, {`...`}
  text = text.replace(/\{\s*`([\s\S]*?)`\s*\}/g, (_m, inner: string) => unescapeTemplateLiteral(inner));
  text = text.replace(/\{\s*"([^"]*)"\s*\}/g, "$1");
  text = text.replace(/\{\s*'([^']*)'\s*\}/g, "$1");

  // Expand simple frontmatter string variables like {unixInstallCmd}
  text = text.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, varName: string) => vars.get(varName) ?? " ");

  // Strip inline formatting tags without inserting artificial spaces,
  // and replace block/other tags with spaces so words don't merge.
  text = text.replace(/<\/?(?:code|strong|em|b|i|a|span|kbd|small|mark|sub|sup)\b[^>]*>/gi, "");
  text = text.replace(/<[^>]+>/g, " ");
  text = decodeHtmlEntities(text);
  return normalizeWhitespace(text);
}

function extractFirstHeading(fragment: string, tag: "h1" | "h2" | "h3", vars: Map<string, string>): string | null {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i");
  const match = fragment.match(re);
  if (!match?.[1]) return null;
  return htmlToPlainText(match[1], vars, false);
}

function extractFirstParagraph(fragment: string, vars: Map<string, string>): string {
  const withoutHeadings = fragment
    .replace(/<h[1-4]\b[\s\S]*?<\/h[1-4]>/gi, " ")
    .replace(/<span class="section-index"[\s\S]*?<\/span>/gi, " ")
    .replace(/<div class="meta-line"[\s\S]*?<\/div>/gi, " ");
  const pMatch = withoutHeadings.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
  if (pMatch?.[1]) {
    const text = htmlToPlainText(pMatch[1], vars, false);
    if (text.length > 20) return truncateExcerpt(text);
  }
  return truncateExcerpt(htmlToPlainText(withoutHeadings, vars, false));
}

function parseStaticAstroPage(source: string, config: StaticPageConfig): SearchEntry[] {
  const entries: SearchEntry[] = [];

  let frontmatter = "";
  let markup = source;
  const fmMatch = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (fmMatch) {
    frontmatter = fmMatch[1] ?? "";
    markup = fmMatch[2] ?? "";
  }
  const vars = extractFrontmatterStrings(frontmatter);

  // Strip trailing <script> blocks
  markup = markup.replace(/<script\b[\s\S]*?<\/script>/gi, "");

  // 1. Page overview from <header ...> or whole page (for demo.astro which uses <section class="demo-page">)
  const headerMatch = markup.match(/<header\b([^>]*)>([\s\S]*?)<\/header>/i);
  if (headerMatch) {
    const headerAttrs = headerMatch[1] ?? "";
    const headerHtml = headerMatch[2] ?? "";
    const idMatch = headerAttrs.match(/\bid="([^"]+)"/);
    const headerId = idMatch?.[1];
    const h1 = extractFirstHeading(headerHtml, "h1", vars) || config.page;
    const body = htmlToPlainText(headerHtml, vars, true);
    const excerpt = extractFirstParagraph(headerHtml, vars);
    entries.push({
      id: `page:${config.url}`,
      title: h1,
      section: config.page,
      page: config.page,
      url: headerId ? `${config.url}#${headerId}` : config.url,
      category: "Guide",
      excerpt,
      body,
      keywords: config.keywords,
    });
  } else {
    const h1 = extractFirstHeading(markup, "h1", vars) || config.page;
    const body = htmlToPlainText(markup, vars, true);
    const excerpt = extractFirstParagraph(markup, vars);
    entries.push({
      id: `page:${config.url}`,
      title: h1,
      section: config.page,
      page: config.page,
      url: config.url,
      category: "Guide",
      excerpt,
      body,
      keywords: config.keywords,
    });
    return entries;
  }

  // 2. Parse each <section id="...">...</section>
  const sectionRe = /<section\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/section>/gi;
  for (const secMatch of markup.matchAll(sectionRe)) {
    const secId = secMatch[1];
    const secHtml = secMatch[2] ?? "";
    if (!secId) continue;

    const h2 = extractFirstHeading(secHtml, "h2", vars) || secId;

    // Check for <h3 id="..."> subsections inside this section
    const h3Re = /<h3\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h3>/gi;
    const h3Matches = Array.from(secHtml.matchAll(h3Re));

    if (h3Matches.length === 0) {
      const body = htmlToPlainText(secHtml, vars, true);
      const excerpt = extractFirstParagraph(secHtml, vars);
      entries.push({
        id: `sec:${config.url}#${secId}`,
        title: h2,
        section: config.page,
        page: config.page,
        url: `${config.url}#${secId}`,
        category: "Guide",
        excerpt,
        body,
      });
    } else {
      // Intro part of the section before the first <h3 id="...">
      const firstIdx = h3Matches[0]!.index ?? 0;
      const introHtml = secHtml.slice(0, firstIdx);
      const introBody = htmlToPlainText(introHtml, vars, true);
      const introExcerpt = extractFirstParagraph(introHtml, vars) || extractFirstParagraph(secHtml, vars);

      entries.push({
        id: `sec:${config.url}#${secId}`,
        title: h2,
        section: config.page,
        page: config.page,
        url: `${config.url}#${secId}`,
        category: "Guide",
        excerpt: introExcerpt,
        body: introBody || h2,
      });

      // Individual <h3 id="..."> subsections
      for (let i = 0; i < h3Matches.length; i++) {
        const cur = h3Matches[i]!;
        const next = h3Matches[i + 1];
        const subId = cur[1];
        const subTitle = htmlToPlainText(cur[2] ?? "", vars, false);
        if (!subId || !subTitle) continue;

        const start = (cur.index ?? 0) + cur[0].length;
        const end = next?.index ?? secHtml.length;
        const subHtml = secHtml.slice(start, end);
        const subBody = htmlToPlainText(subHtml, vars, true);
        const subExcerpt = extractFirstParagraph(subHtml, vars) || truncateExcerpt(subBody);

        entries.push({
          id: `sub:${config.url}#${subId}`,
          title: subTitle,
          section: `${config.page} › ${h2}`,
          page: config.page,
          url: `${config.url}#${subId}`,
          category: "Guide",
          excerpt: subExcerpt,
          body: `${subTitle} ${subBody}`.trim(),
        });
      }
    }
  }

  return entries;
}

function buildCliReferenceEntries(): SearchEntry[] {
  const entries: SearchEntry[] = [];

  // Overview entry for /cli/
  entries.push({
    id: "page:/cli/",
    title: "CLI & Options Reference",
    section: "CLI Reference",
    page: "CLI Reference",
    url: "/cli/",
    category: "Guide",
    excerpt:
      "Every prozen command, subcommand, flag, alias, default value, --grant rule, environment variable, and editor command in one place.",
    body: "CLI Reference commands subcommands flags options aliases defaults grant rules environment variables editor bridges prozen --help prozen help",
    keywords: ["cli", "commands", "flags", "options", "reference", "help"],
  });

  // 1. All CLI commands + their options + subItems
  for (const cmd of CLI_COMMANDS) {
    const optionFlagNames: string[] = [];
    const optionTextParts: string[] = [];

    for (const group of cmd.optionGroups) {
      for (const opt of group.options) {
        optionFlagNames.push(opt.flags);
        if (opt.env) optionFlagNames.push(opt.env);
        optionTextParts.push(`${opt.flags} ${opt.arg ?? ""} ${stripInlineBackticks(opt.description)}`);
      }
    }

    const subItemParts: string[] = [];
    if (cmd.subItems) {
      for (const item of cmd.subItems.items) {
        optionFlagNames.push(item.name);
        if (item.aliases) optionFlagNames.push(item.aliases);
        subItemParts.push(`${item.name} ${item.aliases ?? ""} ${stripInlineBackticks(item.description)}`);
      }
    }

    const summaryClean = stripInlineBackticks(cmd.summary);
    const notesClean = (cmd.notes ?? []).map(stripInlineBackticks).join(" ");

    entries.push({
      id: `cli:cmd:${cmd.id}`,
      title: cmd.name,
      section: "CLI Reference",
      page: "CLI Reference",
      url: `/cli/#${cmd.id}`,
      category: "Command",
      mono: true,
      excerpt: summaryClean,
      body: normalizeWhitespace(
        [
          cmd.name,
          ...(cmd.aliases ?? []),
          summaryClean,
          cmd.usage.join(" "),
          notesClean,
          ...subItemParts,
          ...optionTextParts,
          cmd.examples,
        ].join(" "),
      ),
      keywords: [cmd.shortLabel, ...(cmd.aliases ?? []), ...optionFlagNames],
    });

    // Sub-items (e.g. secret backends: env-file, age, pass-cli, 1password; export targets: cloudflare, docker)
    if (cmd.subItems) {
      for (const item of cmd.subItems.items) {
        const descClean = stripInlineBackticks(item.description);
        entries.push({
          id: `cli:subitem:${cmd.id}:${item.name}`,
          title: `${cmd.name} ${item.name}`,
          section: `CLI › ${cmd.name}`,
          page: "CLI Reference",
          url: `/cli/#${cmd.id}`,
          category: "Flag",
          mono: true,
          excerpt: truncateExcerpt(descClean),
          body: normalizeWhitespace(`${cmd.name} ${item.name} ${item.aliases ?? ""} ${descClean}`),
          keywords: [cmd.shortLabel, ...(item.aliases ? item.aliases.split(/[\s,]+/) : [])],
        });
      }
    }

    // Individual command options/flags
    for (const group of cmd.optionGroups) {
      for (const opt of group.options) {
        const descClean = stripInlineBackticks(opt.description);
        const flagTitle = opt.arg ? `${opt.flags} ${opt.arg}` : opt.flags;
        const flagTokens = opt.flags
          .split(/[,\s/]+/)
          .map((t) => t.trim())
          .filter(Boolean);
        const metaParts = [
          opt.defaultVal ? `Default: ${opt.defaultVal}` : "",
          opt.env ? `Env: ${opt.env}` : "",
        ].filter(Boolean);

        entries.push({
          id: `cli:opt:${cmd.id}:${opt.flags}`,
          title: flagTitle,
          section: `CLI › ${cmd.name}`,
          page: "CLI Reference",
          url: `/cli/#${cmd.id}`,
          category: "Flag",
          mono: true,
          excerpt: truncateExcerpt(metaParts.length > 0 ? `${descClean} (${metaParts.join(" · ")})` : descClean),
          body: normalizeWhitespace(
            `${cmd.name} ${group.title} ${opt.flags} ${opt.arg ?? ""} ${opt.env ?? ""} ${opt.defaultVal ?? ""} ${descClean}`,
          ),
          keywords: [...flagTokens, ...(opt.env ? [opt.env] : []), cmd.shortLabel],
        });
      }
    }
  }

  // 2. Shared Pass-1 Render Options
  for (const opt of SHARED_PASS1_OPTIONS) {
    const descClean = stripInlineBackticks(opt.description);
    const flagTitle = opt.arg ? `${opt.flags} ${opt.arg}` : opt.flags;
    entries.push({
      id: `cli:pass1:${opt.flags}`,
      title: flagTitle,
      section: "CLI › Pass-1 Render Options",
      page: "CLI Reference",
      url: "/cli/#pass1-options",
      category: "Flag",
      mono: true,
      excerpt: truncateExcerpt(opt.defaultVal ? `${descClean} (Default: ${opt.defaultVal})` : descClean),
      body: normalizeWhitespace(`pass-1 render options quarto cache ${opt.flags} ${opt.arg ?? ""} ${opt.defaultVal ?? ""} ${descClean}`),
      keywords: [opt.flags, "pass-1", "quarto", "render"],
    });
  }

  // 3. Shared Relay Connection Options
  for (const opt of SHARED_RELAY_CONNECTION_OPTIONS) {
    const descClean = stripInlineBackticks(opt.description);
    const flagTitle = opt.arg ? `${opt.flags} ${opt.arg}` : opt.flags;
    entries.push({
      id: `cli:relayconn:${opt.flags}`,
      title: flagTitle,
      section: "CLI › Relay Connection Options",
      page: "CLI Reference",
      url: "/cli/#relay-connection-options",
      category: "Flag",
      mono: true,
      excerpt: truncateExcerpt(opt.env ? `${descClean} (Env: ${opt.env})` : descClean),
      body: normalizeWhitespace(`relay connection options ${opt.flags} ${opt.arg ?? ""} ${opt.env ?? ""} ${descClean}`),
      keywords: [opt.flags, ...(opt.env ? [opt.env] : []), "relay"],
    });
  }

  // 4. --grant rules
  entries.push({
    id: "cli:section:grant-rules",
    title: "--grant <email>:<rules> Rule Reference",
    section: "CLI › Shared Options",
    page: "CLI Reference",
    url: "/cli/#grant-rules",
    category: "Flag",
    mono: true,
    excerpt:
      "Per-collaborator permission overrides for role, branch scope (main-only, all-branches, branches=...), revision history, and comment moderation.",
    body: normalizeWhitespace(
      `--grant rule reference publish access ${GRANT_RULES.map((r) => `${r.category} ${r.tokens} ${stripInlineBackticks(r.effect)}`).join(" ")}`,
    ),
    keywords: ["--grant", "grant", "permissions", "roles", "branches", "history", "comments"],
  });

  // 5. Environment variables
  for (const envVar of CLI_ENV_VARS) {
    const descClean = stripInlineBackticks(envVar.description);
    const envNames = envVar.name.split(/\s*\/\s*/).map((s) => s.trim());
    entries.push({
      id: `cli:env:${envVar.name}`,
      title: envVar.name,
      section: `CLI › Env (${envVar.scope})`,
      page: "CLI Reference",
      url: "/cli/#env-vars",
      category: "Env",
      mono: true,
      excerpt: truncateExcerpt(envVar.defaultVal ? `${descClean} (Default: ${envVar.defaultVal})` : descClean),
      body: normalizeWhitespace(`${envVar.name} ${envVar.scope} ${envVar.defaultVal ?? ""} ${descClean}`),
      keywords: [...envNames, "env", "environment variable"],
    });
  }

  // 6. Browser autocomplete triggers & shortcuts
  for (const trig of BROWSER_AUTOCOMPLETE_TRIGGERS) {
    const descClean = stripInlineBackticks(trig.description);
    entries.push({
      id: `cli:editor:browser-trigger:${trig.scope}`,
      title: `${trig.trigger} — ${trig.scope}`,
      section: "CLI › Browser Editor Autocomplete",
      page: "CLI Reference",
      url: "/cli/#editor-reference",
      category: "Editor",
      excerpt: truncateExcerpt(descClean),
      body: normalizeWhitespace(`browser editor codemirror autocomplete ${trig.trigger} ${trig.scope} ${descClean}`),
      keywords: ["autocomplete", "browser", "codemirror", trig.trigger, trig.scope],
    });
  }

  for (const kb of BROWSER_EDITOR_KEYBINDINGS) {
    const descClean = stripInlineBackticks(kb.description);
    entries.push({
      id: `cli:editor:browser-key:${kb.key}`,
      title: kb.key,
      section: "CLI › Browser Editor Shortcuts",
      page: "CLI Reference",
      url: "/cli/#editor-reference",
      category: "Editor",
      mono: true,
      excerpt: truncateExcerpt(descClean),
      body: normalizeWhitespace(`browser editor shortcut keybinding ${kb.key} ${descClean}`),
      keywords: ["shortcut", "keybinding", "browser", kb.key],
    });
  }

  // 7. Neovim commands & options
  for (const nc of NEOVIM_COMMANDS) {
    const descClean = stripInlineBackticks(nc.description);
    entries.push({
      id: `cli:editor:nvim-cmd:${nc.command}`,
      title: nc.command,
      section: "CLI › Neovim Commands",
      page: "CLI Reference",
      url: "/cli/#editor-reference",
      category: "Editor",
      mono: true,
      excerpt: truncateExcerpt(descClean),
      body: normalizeWhitespace(`neovim nvim lua plugin ${nc.command} ${descClean}`),
      keywords: ["neovim", "nvim", nc.command.split(" ")[0] ?? nc.command],
    });
  }

  for (const no of NEOVIM_OPTIONS) {
    const descClean = stripInlineBackticks(no.description);
    entries.push({
      id: `cli:editor:nvim-opt:${no.option}`,
      title: no.option,
      section: "CLI › Neovim Options",
      page: "CLI Reference",
      url: "/cli/#editor-reference",
      category: "Editor",
      mono: true,
      excerpt: truncateExcerpt(`${descClean} (Default: ${no.defaultVal})`),
      body: normalizeWhitespace(`neovim nvim opts ${no.option} ${no.defaultVal} ${descClean}`),
      keywords: ["neovim", "nvim", no.option],
    });
  }

  // 8. VS Code / Positron commands & settings
  for (const vc of VSCODE_COMMANDS) {
    const descClean = stripInlineBackticks(vc.description);
    entries.push({
      id: `cli:editor:vscode-cmd:${vc.id}`,
      title: vc.title,
      section: "CLI › Positron & VS Code",
      page: "CLI Reference",
      url: "/cli/#editor-reference",
      category: "Editor",
      excerpt: truncateExcerpt(`${descClean} (${vc.id})`),
      body: normalizeWhitespace(`vscode positron extension command ${vc.title} ${vc.id} ${descClean}`),
      keywords: ["vscode", "positron", vc.id, vc.title],
    });
  }

  for (const vs of VSCODE_SETTINGS) {
    const descClean = stripInlineBackticks(vs.description);
    entries.push({
      id: `cli:editor:vscode-set:${vs.setting}`,
      title: vs.setting,
      section: "CLI › Positron & VS Code Settings",
      page: "CLI Reference",
      url: "/cli/#editor-reference",
      category: "Editor",
      mono: true,
      excerpt: truncateExcerpt(`${descClean} (Default: ${vs.defaultVal})`),
      body: normalizeWhitespace(`vscode positron setting ${vs.setting} ${vs.defaultVal} ${descClean}`),
      keywords: ["vscode", "positron", vs.setting],
    });
  }

  return entries;
}

function resolveDefaultPagesDir(): string {
  const candidates = [
    resolve(dirname(fileURLToPath(import.meta.url)), "..", "pages"),
    resolve(process.cwd(), "src", "pages"),
    resolve(process.cwd(), "site", "src", "pages"),
  ];
  for (const dir of candidates) {
    if (existsSync(resolve(dir, "index.astro"))) {
      return dir;
    }
  }
  return candidates[0]!;
}

export function buildSearchIndex(pagesDir?: string): SearchEntry[] {
  const resolvedPagesDir = pagesDir ?? resolveDefaultPagesDir();

  const entries: SearchEntry[] = [];

  for (const pageConfig of STATIC_PAGES) {
    const fullPath = resolve(resolvedPagesDir, pageConfig.file);
    const source = readFileSync(fullPath, "utf8");
    entries.push(...parseStaticAstroPage(source, pageConfig));
  }

  entries.push(...buildCliReferenceEntries());

  return entries;
}
