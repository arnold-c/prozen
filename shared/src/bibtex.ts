import type { CitationInfo } from "./protocol.ts";

/**
 * Pure TypeScript BibTeX parser producing approximate author-year citation strings
 * for newly typed citations before the next Pass-1 Quarto sync.
 */

export interface BibEntry {
  key: string;
  type: string;
  fields: Record<string, string>;
}

const TEX_ACCENTS: Array<[RegExp, string]> = [
  [/\\["'`^~=.](?:\{([a-zA-Z])\}|([a-zA-Z]))/g, "$1$2"],
  [/\\c\{([cCsS])\}/g, "$1"],
  [/\\v\{([a-zA-Z])\}/g, "$1"],
  [/\\o\b/g, "o"],
  [/\\O\b/g, "O"],
  [/\\aa\b/g, "a"],
  [/\\AA\b/g, "A"],
  [/\\ss\b/g, "ss"],
  [/\\&/g, "&"],
  [/\\%/g, "%"],
  [/--+/g, "–"],
];

function cleanTex(raw: string): string {
  let out = raw.replace(/\s+/g, " ").trim();
  for (const [re, rep] of TEX_ACCENTS) {
    out = out.replace(re, rep);
  }
  // Remove protecting braces
  out = out.replace(/[{}]/g, "");
  return out.trim();
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function extractSurname(authorRaw: string): string {
  const cleaned = cleanTex(authorRaw);
  if (!cleaned) return "";

  // "Last, First" format
  const commaIdx = cleaned.indexOf(",");
  if (commaIdx !== -1) {
    return cleaned.slice(0, commaIdx).trim();
  }

  // "First Middle Last" format (handle von-particles like "van der Waals" or "de la Cruz")
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return cleaned;

  const particles = new Set(["van", "von", "de", "del", "della", "der", "den", "la", "le", "di", "da", "du"]);
  let idx = parts.length - 1;
  while (idx > 1 && particles.has(parts[idx - 1]!.toLowerCase())) {
    idx--;
  }
  return parts.slice(idx).join(" ");
}

function formatAuthorShort(authorField: string): string {
  if (!authorField.trim()) return "Unknown";
  // Split on top-level ` and ` (case-insensitive) respecting braces
  const authors: string[] = [];
  let depth = 0;
  let current = "";
  const lower = authorField.toLowerCase();

  for (let i = 0; i < authorField.length; i++) {
    const ch = authorField[i]!;
    if (ch === "{") depth++;
    else if (ch === "}" && depth > 0) depth--;

    if (depth === 0 && lower.startsWith(" and ", i)) {
      authors.push(current.trim());
      current = "";
      i += 4;
      continue;
    }
    current += ch;
  }
  if (current.trim()) authors.push(current.trim());

  const surnames = authors.map(extractSurname).filter(Boolean);
  if (surnames.length === 0) return "Unknown";
  if (surnames.length === 1) return surnames[0]!;
  if (surnames.length === 2) return `${surnames[0]} & ${surnames[1]}`;
  return `${surnames[0]} et al.`;
}

export function parseBibtex(source: string): BibEntry[] {
  const entries: BibEntry[] = [];
  const strings = new Map<string, string>();
  const len = source.length;
  let i = 0;

  const skipWsAndComments = () => {
    while (i < len) {
      if (/\s/.test(source[i]!)) {
        i++;
      } else if (source[i] === "%") {
        while (i < len && source[i] !== "\n") i++;
      } else {
        break;
      }
    }
  };

  const readBraced = (): string => {
    let depth = 1;
    i++; // skip opening {
    const start = i;
    while (i < len && depth > 0) {
      if (source[i] === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (source[i] === "{") depth++;
      else if (source[i] === "}") depth--;
      i++;
    }
    return source.slice(start, Math.max(start, i - 1));
  };

  const readQuoted = (): string => {
    i++; // skip opening "
    const start = i;
    let depth = 0;
    while (i < len) {
      if (source[i] === "\\" && i + 1 < len) {
        i += 2;
        continue;
      }
      if (source[i] === "{") depth++;
      else if (source[i] === "}" && depth > 0) depth--;
      else if (source[i] === '"' && depth === 0) {
        const res = source.slice(start, i);
        i++;
        return res;
      }
      i++;
    }
    return source.slice(start);
  };

  const readValue = (): string => {
    const parts: string[] = [];
    while (i < len) {
      skipWsAndComments();
      const ch = source[i];
      if (ch === "{") {
        parts.push(readBraced());
      } else if (ch === '"') {
        parts.push(readQuoted());
      } else {
        const start = i;
        while (i < len && !/[\s,})#]/.test(source[i]!)) i++;
        const token = source.slice(start, i);
        parts.push(strings.get(token.toLowerCase()) ?? token);
      }
      skipWsAndComments();
      if (source[i] === "#") {
        i++;
        continue;
      }
      break;
    }
    return parts.join("");
  };

  while (i < len) {
    const atIdx = source.indexOf("@", i);
    if (atIdx === -1) break;
    i = atIdx + 1;

    const typeStart = i;
    while (i < len && /[a-zA-Z0-9_-]/.test(source[i]!)) i++;
    const type = source.slice(typeStart, i).toLowerCase();
    skipWsAndComments();

    const openDelim = source[i];
    if (openDelim !== "{" && openDelim !== "(") continue;
    const closeDelim = openDelim === "{" ? "}" : ")";
    i++; // consume delimiter

    if (type === "comment" || type === "preamble") {
      let depth = 1;
      while (i < len && depth > 0) {
        if (source[i] === openDelim) depth++;
        else if (source[i] === closeDelim) depth--;
        i++;
      }
      continue;
    }

    if (type === "string") {
      skipWsAndComments();
      const nameStart = i;
      while (i < len && /[a-zA-Z0-9_-]/.test(source[i]!)) i++;
      const name = source.slice(nameStart, i).toLowerCase();
      skipWsAndComments();
      if (source[i] === "=") {
        i++;
        const val = readValue();
        if (name) strings.set(name, val);
      }
      skipWsAndComments();
      if (source[i] === closeDelim) i++;
      continue;
    }

    skipWsAndComments();
    const keyStart = i;
    while (i < len && source[i] !== "," && source[i] !== closeDelim && !/\s/.test(source[i]!)) {
      i++;
    }
    const key = source.slice(keyStart, i).trim();
    skipWsAndComments();
    if (source[i] === ",") i++;

    const fields: Record<string, string> = {};
    while (i < len) {
      skipWsAndComments();
      if (source[i] === closeDelim) {
        i++;
        break;
      }
      const fieldStart = i;
      while (i < len && /[a-zA-Z0-9_-]/.test(source[i]!)) i++;
      const fieldName = source.slice(fieldStart, i).toLowerCase();
      skipWsAndComments();
      if (source[i] !== "=") {
        // Recover by skipping to next comma or closeDelim
        while (i < len && source[i] !== "," && source[i] !== closeDelim) i++;
        if (source[i] === ",") i++;
        continue;
      }
      i++; // consume =
      const val = readValue();
      if (fieldName) {
        fields[fieldName] = val;
      }
      skipWsAndComments();
      if (source[i] === ",") i++;
    }

    if (key) {
      entries.push({ key, type, fields });
    }
  }

  return entries;
}

export function bibEntriesToCitations(entries: BibEntry[]): Record<string, CitationInfo> {
  const result: Record<string, CitationInfo> = {};

  for (const entry of entries) {
    const authorRaw = entry.fields.author || entry.fields.editor || entry.fields.organization || "";
    const authorShort = formatAuthorShort(authorRaw);
    const yearMatch = (entry.fields.year || entry.fields.date || "").match(/\d{4}/);
    const year = yearMatch ? yearMatch[0] : "n.d.";
    const title = cleanTex(entry.fields.title || "");
    const venue = cleanTex(entry.fields.journal || entry.fields.booktitle || entry.fields.publisher || "");

    const hoverParts = [
      cleanTex(authorRaw) || authorShort,
      `(${year}).`,
      title ? `${title}.` : "",
      venue ? `<em>${escapeHtml(venue)}</em>.` : "",
    ].filter(Boolean);

    result[entry.key] = {
      key: entry.key,
      inline: `${authorShort} (${year})`,
      paren: `${authorShort}, ${year}`,
      href: `#ref-${entry.key}`,
      hoverHtml: `<div class="csl-entry">${hoverParts.map((p) => (p.startsWith("<em>") ? p : escapeHtml(p))).join(" ")}</div>`,
      title: title || undefined,
      fromBibOnly: true,
    };
  }

  return result;
}
