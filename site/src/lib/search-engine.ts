import type { SearchCategory, SearchEntry } from "./search-index";

export type CategoryFilter = "All" | SearchCategory;

export interface SearchResult {
  entry: SearchEntry;
  score: number;
  snippet: string;
}

export interface QuickLink {
  title: string;
  section: string;
  url: string;
  category: SearchCategory;
  excerpt: string;
  mono?: boolean;
}

export const QUICK_LINKS: QuickLink[] = [
  {
    title: "Walkthrough & Two-Pass Architecture",
    section: "Walkthrough",
    url: "/",
    category: "Guide",
    excerpt: "How Prozen keeps Quarto code outputs frozen while morphing prose in 10–30 ms.",
  },
  {
    title: "Interactive Browser Demo",
    section: "Demo",
    url: "/demo/",
    category: "Guide",
    excerpt: "Try inline editing, KaTeX math, history graphs, and 2-user CRDT sync in your browser.",
  },
  {
    title: "Install & Shell Autocomplete",
    section: "Install",
    url: "/install/",
    category: "Guide",
    excerpt: "Install the standalone binary on macOS, Linux, or Windows and configure editor bridges.",
  },
  {
    title: "Remote Collaboration Relay",
    section: "Remote Relay",
    url: "/relay/",
    category: "Guide",
    excerpt: "Air-gapped co-authoring over HTTPS with Cloudflare Workers or self-hosted Docker.",
  },
  {
    title: "Cloudflare Workers + Zero Trust Setup",
    section: "Cloudflare Setup",
    url: "/relay/cloudflare/",
    category: "Guide",
    excerpt: "Step-by-step guide to R2 activation, Service Tokens, Access policies, and verification.",
  },
  {
    title: "CLI & Options Reference",
    section: "CLI Reference",
    url: "/cli/",
    category: "Command",
    excerpt: "Every prozen command, subcommand, flag, --grant rule, env var, and editor shortcut.",
  },
];

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function tokenizeQuery(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Checks whether `needle` appears as an ordered character subsequence in `haystack`
 * with a tight enough span to avoid noisy matches.
 */
function fuzzySubsequenceScore(haystack: string, needle: string): number {
  if (needle.length < 3) return 0;
  let hi = 0;
  let first = -1;
  let consecutive = 0;
  let maxConsecutive = 0;

  for (let ni = 0; ni < needle.length; ni++) {
    const ch = needle[ni]!;
    const found = haystack.indexOf(ch, hi);
    if (found === -1) return 0;
    if (first === -1) first = found;
    if (found === hi && ni > 0) {
      consecutive++;
      if (consecutive > maxConsecutive) maxConsecutive = consecutive;
    } else {
      consecutive = 0;
    }
    hi = found + 1;
  }

  const span = hi - first;
  if (span > needle.length * 2.4) return 0;
  return 6 + maxConsecutive * 2;
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const prev = text[index - 1]!;
  return /[\s/.,:;()[\]{}<>"'`_-]/.test(prev);
}

function extractSnippet(entry: SearchEntry, terms: string[], maxLen = 155): string {
  const excerptLower = entry.excerpt.toLowerCase();
  if (terms.some((t) => excerptLower.includes(t))) {
    return entry.excerpt.length <= maxLen ? entry.excerpt : `${entry.excerpt.slice(0, maxLen - 1).trimEnd()}…`;
  }

  const body = entry.body;
  const bodyLower = body.toLowerCase();
  let bestPos = -1;
  for (const term of terms) {
    const idx = bodyLower.indexOf(term);
    if (idx !== -1 && (bestPos === -1 || idx < bestPos)) {
      bestPos = idx;
    }
  }

  if (bestPos === -1) {
    return entry.excerpt.length <= maxLen ? entry.excerpt : `${entry.excerpt.slice(0, maxLen - 1).trimEnd()}…`;
  }

  const lead = 45;
  let start = Math.max(0, bestPos - lead);
  if (start > 0) {
    const nextSpace = body.indexOf(" ", start);
    if (nextSpace !== -1 && nextSpace < bestPos) {
      start = nextSpace + 1;
    }
  }

  let end = Math.min(body.length, start + maxLen);
  if (end < body.length) {
    const lastSpace = body.lastIndexOf(" ", end);
    if (lastSpace > bestPos + 10) {
      end = lastSpace;
    }
  }

  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  return `${prefix}${body.slice(start, end).trim()}${suffix}`;
}

export function highlightMatches(text: string, query: string): string {
  const terms = tokenizeQuery(query)
    .filter((t) => t.length >= 1)
    .sort((a, b) => b.length - a.length);

  if (terms.length === 0) return escapeHtml(text);

  const escapedPattern = terms
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const re = new RegExp(`(${escapedPattern})`, "gi");

  let result = "";
  let lastIndex = 0;
  for (const match of text.matchAll(re)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      result += escapeHtml(text.slice(lastIndex, idx));
    }
    result += `<mark>${escapeHtml(match[0])}</mark>`;
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    result += escapeHtml(text.slice(lastIndex));
  }
  return result;
}

export function searchDocs(
  entries: SearchEntry[],
  query: string,
  options?: { category?: CategoryFilter; limit?: number },
): SearchResult[] {
  const rawQuery = query.trim();
  const terms = tokenizeQuery(rawQuery);
  if (terms.length === 0) return [];

  const category = options?.category ?? "All";
  const limit = options?.limit ?? 24;
  const fullLower = rawQuery.toLowerCase();

  const looksLikeFlag = terms.some((t) => t.startsWith("-"));
  const looksLikeEnv = /[A-Z]{2,}_[A-Z0-9_]*/.test(rawQuery) || fullLower.startsWith("prozen_") || fullLower.startsWith("cf_");
  const looksLikeCommand = fullLower.startsWith("prozen ") || fullLower.startsWith("relay ");

  const candidates = category === "All" ? entries : entries.filter((e) => e.category === category);

  const exactResults: SearchResult[] = [];

  for (const entry of candidates) {
    const titleLower = entry.title.toLowerCase();
    const sectionLower = entry.section.toLowerCase();
    const excerptLower = entry.excerpt.toLowerCase();
    const bodyLower = entry.body.toLowerCase();
    const keywordsLower = (entry.keywords ?? []).map((k) => k.toLowerCase());
    const keywordsJoined = keywordsLower.join(" ");

    const combined = `${titleLower} ${sectionLower} ${keywordsJoined} ${excerptLower} ${bodyLower}`;

    // Every query term must match somewhere in the entry for exact pass
    if (!terms.every((t) => combined.includes(t))) {
      continue;
    }

    let score = 0;

    // Full-phrase bonuses (use max of title vs keyword exact match to avoid double-counting)
    let phraseScore = 0;
    if (titleLower === fullLower) {
      phraseScore = 220;
    } else if (titleLower.startsWith(fullLower)) {
      phraseScore = 150;
    } else if (titleLower.includes(fullLower)) {
      phraseScore = 100;
    }

    let kwPhraseScore = 0;
    if (keywordsLower.some((kw) => kw === fullLower)) {
      kwPhraseScore = 140;
    } else if (keywordsLower.some((kw) => kw.startsWith(fullLower))) {
      kwPhraseScore = 80;
    }

    score += Math.max(phraseScore, kwPhraseScore);

    if (bodyLower.includes(fullLower) && terms.length > 1) {
      score += 40;
    }

    // Per-term scoring
    for (const term of terms) {
      const titleIdx = titleLower.indexOf(term);
      if (titleIdx !== -1) {
        score += titleIdx === 0 ? 48 : isWordBoundary(titleLower, titleIdx) ? 38 : 24;
      }

      if (keywordsLower.some((kw) => kw === term)) {
        score += 36;
      } else if (keywordsJoined.includes(term)) {
        score += 18;
      }

      if (sectionLower.includes(term)) {
        score += 16;
      }

      if (excerptLower.includes(term)) {
        score += 14;
      }

      const bodyIdx = bodyLower.indexOf(term);
      if (bodyIdx !== -1) {
        score += isWordBoundary(bodyLower, bodyIdx) ? 10 : 5;
      }
    }

    // Intent-aware category tie-breakers
    if (looksLikeFlag && entry.category === "Flag") {
      score += 32;
    } else if (looksLikeEnv && entry.category === "Env") {
      score += 40;
    } else if (looksLikeCommand && entry.category === "Command") {
      score += 35;
    } else if (!looksLikeFlag && !looksLikeEnv) {
      // On general prose/topic queries, prefer Guides & Commands over individual option rows
      if (entry.category === "Guide") score += 26;
      else if (entry.category === "Command") score += 18;
      else if (entry.category === "Editor") score += 10;
    }

    exactResults.push({
      entry,
      score,
      snippet: extractSnippet(entry, terms),
    });
  }

  if (exactResults.length > 0) {
    exactResults.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
    return exactResults.slice(0, limit);
  }

  // Gentle fuzzy fallback when exact substring matching finds nothing
  const fuzzyResults: SearchResult[] = [];
  for (const entry of candidates) {
    const target = `${entry.title} ${(entry.keywords ?? []).join(" ")} ${entry.section}`.toLowerCase();
    let score = 0;
    let matchedAll = true;
    for (const term of terms) {
      const fScore = fuzzySubsequenceScore(target, term);
      if (fScore === 0) {
        matchedAll = false;
        break;
      }
      score += fScore;
    }
    if (matchedAll && score > 0) {
      fuzzyResults.push({
        entry,
        score,
        snippet: entry.excerpt,
      });
    }
  }

  fuzzyResults.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
  return fuzzyResults.slice(0, limit);
}
