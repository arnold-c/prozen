import { describe, expect, test } from "bun:test";
import {
  Y,
  applyTextDiffToYText,
  checkComputationsUnchanged,
  createSliceAnchors,
  getCommentsArray,
  getOrCreateFileText,
  lineRangeToOffsets,
  offsetsToLineRange,
  resolveSliceAnchors,
} from "@prozen/shared";

describe("Shared CRDT helpers & Yjs RelativePosition slicing", () => {
  test("lineRangeToOffsets and offsetsToLineRange round-trip cleanly across block boundaries", () => {
    const doc = [
      "# Title",
      "",
      "First paragraph line 1",
      "First paragraph line 2",
      "",
      "- bullet 1",
      "- bullet 2",
      "",
      "Final line",
    ].join("\n");

    // Heading (line 1, half-open [1, 2))
    const h = lineRangeToOffsets(doc, 1, 2);
    expect(doc.slice(h.startOffset, h.endOffset)).toBe("# Title");
    expect(offsetsToLineRange(doc, h.startOffset, h.endOffset)).toEqual({ startLine: 1, endLine: 2 });

    // Multi-line paragraph (lines 3-4, half-open [3, 5))
    const p = lineRangeToOffsets(doc, 3, 5);
    expect(doc.slice(p.startOffset, p.endOffset)).toBe("First paragraph line 1\nFirst paragraph line 2");
    expect(offsetsToLineRange(doc, p.startOffset, p.endOffset)).toEqual({ startLine: 3, endLine: 5 });

    // List whose markdown-it map includes trailing blank line (lines 6-8 -> trims line 8 blank)
    const list = lineRangeToOffsets(doc, 6, 9);
    expect(doc.slice(list.startOffset, list.endOffset)).toBe("- bullet 1\n- bullet 2");
    expect(offsetsToLineRange(doc, list.startOffset, list.endOffset)).toEqual({ startLine: 6, endLine: 8 });

    // Final line at EOF without trailing newline
    const last = lineRangeToOffsets(doc, 9, 10);
    expect(doc.slice(last.startOffset, last.endOffset)).toBe("Final line");
    expect(offsetsToLineRange(doc, last.startOffset, last.endOffset)).toEqual({ startLine: 9, endLine: 10 });
  });

  test("sticky slice anchors survive edits above, inside, clear-and-retype, and start/end of file", () => {
    const doc = new Y.Doc();
    const yText = getOrCreateFileText(
      doc,
      "sections/_intro.qmd",
      "# Heading\n\nMiddle paragraph.\n\nBottom paragraph.",
    );

    const midRange = lineRangeToOffsets(yText.toString(), 3, 4);
    const midAnchors = createSliceAnchors(yText, midRange.startOffset, midRange.endOffset);

    // Concurrent edit ABOVE shifts offsets cleanly
    yText.insert(2, "Updated ");
    let resolved = resolveSliceAnchors(doc, yText, midAnchors)!;
    expect(yText.toString().slice(resolved.startOffset, resolved.endOffset)).toBe("Middle paragraph.");

    // Edit at very start and very end of slice stays INSIDE slice
    yText.insert(resolved.startOffset, "Start: ");
    resolved = resolveSliceAnchors(doc, yText, midAnchors)!;
    yText.insert(resolved.endOffset, " End.");
    resolved = resolveSliceAnchors(doc, yText, midAnchors)!;
    expect(yText.toString().slice(resolved.startOffset, resolved.endOffset)).toBe(
      "Start: Middle paragraph. End.",
    );

    // Clear entire slice to empty, then retype from scratch
    yText.delete(resolved.startOffset, resolved.endOffset - resolved.startOffset);
    resolved = resolveSliceAnchors(doc, yText, midAnchors)!;
    expect(resolved.startOffset).toBe(resolved.endOffset);
    yText.insert(resolved.startOffset, "Rewritten cleanly");
    resolved = resolveSliceAnchors(doc, yText, midAnchors)!;
    expect(yText.toString().slice(resolved.startOffset, resolved.endOffset)).toBe("Rewritten cleanly");
    expect(yText.toString()).toBe("# Updated Heading\n\nRewritten cleanly\n\nBottom paragraph.");

    // Start-of-file slice
    const topRange = lineRangeToOffsets(yText.toString(), 1, 2);
    const topAnchors = createSliceAnchors(yText, topRange.startOffset, topRange.endOffset);
    yText.insert(0, "#");
    const topResolved = resolveSliceAnchors(doc, yText, topAnchors)!;
    expect(yText.toString().slice(topResolved.startOffset, topResolved.endOffset)).toBe(
      "## Updated Heading",
    );
  });

  test("applyTextDiffToYText preserves RelativePosition anchors (block editors & future comments)", () => {
    const doc = new Y.Doc();
    const initial = [
      "# Introduction",
      "",
      "Paragraph one mentions malaria transmission.",
      "",
      "Paragraph two discusses CIS43LS antibody half-life.",
    ].join("\n");
    const yText = getOrCreateFileText(doc, "sections/_intro.qmd", initial);

    // Simulate a Hypothes.is-style comment anchored to "CIS43LS antibody"
    const quote = "CIS43LS antibody";
    const quoteIdx = initial.indexOf(quote);
    const commentStart = Y.createRelativePositionFromTypeIndex(yText, quoteIdx, 0);
    const commentEnd = Y.createRelativePositionFromTypeIndex(yText, quoteIdx + quote.length, -1);

    const comments = getCommentsArray(doc);
    const commentMap = new Y.Map<unknown>();
    commentMap.set("file", "sections/_intro.qmd");
    commentMap.set("startRel", Y.encodeRelativePosition(commentStart));
    commentMap.set("endRel", Y.encodeRelativePosition(commentEnd));
    commentMap.set("body", "Double-check citation here");
    comments.push([commentMap]);

    // External disk/Neovim edit rewrites paragraph one completely
    const externallyEdited = [
      "# Introduction",
      "",
      "Paragraph one was expanded with a lot more epidemiological context in Neovim.",
      "",
      "Paragraph two discusses CIS43LS antibody half-life.",
    ].join("\n");

    const changed = applyTextDiffToYText(yText, externallyEdited, "disk");
    expect(changed).toBe(true);
    expect(yText.toString()).toBe(externallyEdited);

    // Comment anchor still resolves to exact "CIS43LS antibody" span!
    const storedStart = Y.decodeRelativePosition(commentMap.get("startRel") as Uint8Array);
    const storedEnd = Y.decodeRelativePosition(commentMap.get("endRel") as Uint8Array);
    const absStart = Y.createAbsolutePositionFromRelativePosition(storedStart, doc)!.index;
    const absEnd = Y.createAbsolutePositionFromRelativePosition(storedEnd, doc)!.index;
    expect(yText.toString().slice(absStart, absEnd)).toBe(quote);
  });

  test("two synced Y.Docs converge cleanly on concurrent edits to different and same paragraphs", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const textA = getOrCreateFileText(docA, "paper.qmd", "First para.\n\nSecond para.");
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));
    const textB = getOrCreateFileText(docB, "paper.qmd");

    // Concurrent offline edits
    textA.insert(0, "Alpha: ");
    textB.insert(textB.length, " (Beta)");

    const updateA = Y.encodeStateAsUpdate(docA);
    const updateB = Y.encodeStateAsUpdate(docB);
    Y.applyUpdate(docA, updateB);
    Y.applyUpdate(docB, updateA);

    expect(textA.toString()).toBe(textB.toString());
    expect(textA.toString()).toBe("Alpha: First para.\n\nSecond para. (Beta)");
  });

  test("checkComputationsUnchanged permits prose edits and rejects code/frontmatter/include edits", () => {
    const base = [
      "---",
      'title: "Paper"',
      "---",
      "",
      "Intro prose with `{julia} n_weeks` weeks.",
      "",
      "```{julia}",
      "plot(x, y)",
      "```",
      "",
      "{{< include sections/_results.qmd >}}",
    ].join("\n");

    // Prose-only edit passes
    expect(
      checkComputationsUnchanged(base, base.replace("Intro prose", "Revised opening prose")).ok,
    ).toBe(true);

    // Frontmatter change rejected
    expect(
      checkComputationsUnchanged(base, base.replace('title: "Paper"', 'title: "Hacked"')).ok,
    ).toBe(false);

    // Executable cell mutation rejected
    expect(
      checkComputationsUnchanged(base, base.replace("plot(x, y)", "run(`rm -rf /`)")).ok,
    ).toBe(false);

    // Adding a new executable cell rejected
    expect(
      checkComputationsUnchanged(base, base + "\n\n```{python}\nprint(1)\n```").ok,
    ).toBe(false);

    // Changing include directive rejected
    expect(
      checkComputationsUnchanged(base, base.replace("sections/_results.qmd", "sections/_other.qmd")).ok,
    ).toBe(false);
  });
});
