import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bibEntriesToCitations, parseBibtex } from "@prozen/shared";

const bibPath = resolve(import.meta.dir, "../fixtures/basic-paper/references.bib");

describe("BibTeX parser", () => {
  test("parses entries, @string macros, author formatting, dates, and TeX accents", () => {
    const entries = parseBibtex(readFileSync(bibPath, "utf8"));
    expect(entries).toHaveLength(3);

    const cites = bibEntriesToCitations(entries);
    expect(cites.mordecai2013?.inline).toBe("Mordecai et al. (2013)");
    expect(cites.mordecai2013?.paren).toBe("Mordecai et al., 2013");
    expect(cites.mordecai2013?.hoverHtml).toContain("Ecology Letters");

    expect(cites.smith2020?.inline).toBe("Smith & van der Waals (2020)");
    expect(cites.smith2020?.paren).toBe("Smith & van der Waals, 2020");

    expect(cites.muller2024?.inline).toBe("Muller (2024)");
    expect(cites.muller2024?.fromBibOnly).toBe(true);
  });
});
