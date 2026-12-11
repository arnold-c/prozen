import { describe, expect, test } from "bun:test";
import {
  Y,
  addAnchoredComment,
  applyTextDiffToYText,
  checkComputationsUnchanged,
  computeFileDiffStats,
  computeUnifiedDiff,
  deleteAnchoredComment,
  getOrCreateFileText,
  isSafeWatchedFilePath,
  listAnchoredComments,
  replyToAnchoredComment,
  resolveCommentRange,
  setCommentResolved,
  threeWayMergeText,
  validateProseOnlyFiles,
} from "@prozen/shared";

describe("Slice 1: Prose-only security guard, diff/merge, and anchored CRDT comments", () => {
  const baseQmd = [
    "---",
    'title: "Malaria Study"',
    "engine: julia",
    "---",
    "",
    "# Introduction",
    "",
    "We observed `{julia} n_cases` weekly cases across Chimoio.",
    "",
    "```{julia}",
    "#| label: fig-cases",
    "plot_cases()",
    "```",
    "",
    "::: {#fig-diagram}",
    "{{< include diagrams/_flow.qmd >}}",
    "Workflow diagram.",
    ":::",
    "",
    "```{=html}",
    "<div class='legend'>Legend</div>",
    "```",
    "",
    "{{< include sections/_methods.qmd >}}",
    "",
    "Concluding note.",
  ].join("\n");

  test("permits pure prose edits including moving/reusing existing inline expressions", () => {
    const edited = baseQmd
      .replace("across Chimoio.", "across **Chimoio, Mozambique** [@ferrao2017].")
      .replace("Concluding note.", "Updated conclusion referencing `{julia} n_cases` again.");
    expect(checkComputationsUnchanged(baseQmd, edited).ok).toBe(true);
  });

  test("blocks frontmatter, code cells, inline execs, bare R, shortcodes, raw blocks, and active HTML", () => {
    // 1. Frontmatter modification
    expect(
      checkComputationsUnchanged(baseQmd, baseQmd.replace("engine: julia", "filters: [evil.lua]")).ok,
    ).toBe(false);

    // 2. Executable code cell modification
    expect(
      checkComputationsUnchanged(baseQmd, baseQmd.replace("plot_cases()", "run(`whoami`)")).ok,
    ).toBe(false);

    // 3. New inline executable code (Julia / Python)
    expect(
      checkComputationsUnchanged(baseQmd, baseQmd + "\nInjected `{julia} run(`id`)`.").ok,
    ).toBe(false);

    // 4. Bare knitr R inline smuggling even when allowBareR=false
    expect(
      checkComputationsUnchanged(baseQmd, baseQmd + "\nInjected `r system('id')`.", false).ok,
    ).toBe(false);

    // 5. Top-level include tampering
    expect(
      checkComputationsUnchanged(
        baseQmd,
        baseQmd.replace("sections/_methods.qmd", "/etc/passwd"),
      ).ok,
    ).toBe(false);

    // 6. Div-embedded include tampering
    expect(
      checkComputationsUnchanged(
        baseQmd,
        baseQmd.replace("diagrams/_flow.qmd", "../../secret.qmd"),
      ).ok,
    ).toBe(false);

    // 7. New Quarto shortcode injection
    expect(
      checkComputationsUnchanged(baseQmd, baseQmd + "\n{{< env SECRET_KEY >}}").ok,
    ).toBe(false);

    // 8. Raw format block modification
    expect(
      checkComputationsUnchanged(
        baseQmd,
        baseQmd.replace("<div class='legend'>Legend</div>", "<script>alert(1)</script>"),
      ).ok,
    ).toBe(false);

    // 9. New raw {=html} block
    expect(
      checkComputationsUnchanged(baseQmd, baseQmd + "\n```{=html}\n<img src=x onerror=alert(1)>\n```")
        .ok,
    ).toBe(false);

    // 10. Active raw HTML / script / event handler in prose
    expect(
      checkComputationsUnchanged(baseQmd, baseQmd + "\n<script>fetch('https://evil')</script>").ok,
    ).toBe(false);
    expect(
      checkComputationsUnchanged(baseQmd, baseQmd + '\n<img src="x" onerror="alert(1)">').ok,
    ).toBe(false);
    expect(
      checkComputationsUnchanged(baseQmd, baseQmd + '\n<a href="javascript:alert(1)">click</a>').ok,
    ).toBe(false);
  });

  test("validates file allowlist and rejects path traversal or file deletion", () => {
    const allowed = new Set(["paper.qmd", "sections/_intro.qmd"]);
    expect(isSafeWatchedFilePath("sections/_intro.qmd", allowed)).toBe(true);
    expect(isSafeWatchedFilePath("../secrets.env", allowed)).toBe(false);
    expect(isSafeWatchedFilePath("/etc/passwd", allowed)).toBe(false);

    const base = { "paper.qmd": "# Title\n\nHello.\n", "sections/_intro.qmd": "## Intro\n\nBody.\n" };
    expect(
      validateProseOnlyFiles(base, {
        ...base,
        "sections/_intro.qmd": "## Intro\n\nEdited body.\n",
      }).ok,
    ).toBe(true);

    const extraFile = validateProseOnlyFiles(base, { ...base, "evil.qmd": "hi" });
    expect(extraFile.ok).toBe(false);

    const deletedFile = validateProseOnlyFiles(base, { "paper.qmd": base["paper.qmd"] });
    expect(deletedFile.ok).toBe(false);
  });

  test("computes accurate diff stats, unified diffs, and 3-way prose merges", () => {
    const base = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5";
    const local = "Line 1 (host edit)\nLine 2\nLine 3\nLine 4\nLine 5";
    const remote = "Line 1\nLine 2\nLine 3\nLine 4\nLine 5 (collab edit)";

    const stats = computeFileDiffStats(base, remote);
    expect(stats).toEqual({ added: 1, removed: 1, changed: true });

    const udiff = computeUnifiedDiff(base, remote, "sections/_intro.qmd");
    expect(udiff).toContain("--- a/sections/_intro.qmd");
    expect(udiff).toContain("+++ b/sections/_intro.qmd");
    expect(udiff).toContain("-Line 5");
    expect(udiff).toContain("+Line 5 (collab edit)");

    // Non-overlapping 3-way merge succeeds cleanly
    const clean = threeWayMergeText(base, local, remote);
    expect(clean.hasConflicts).toBe(false);
    expect(clean.merged).toBe("Line 1 (host edit)\nLine 2\nLine 3\nLine 4\nLine 5 (collab edit)");

    // Overlapping edits on Line 3 produce conflict markers
    const conflictLocal = "Line 1\nLine 2\nLine 3 local\nLine 4\nLine 5";
    const conflictRemote = "Line 1\nLine 2\nLine 3 remote\nLine 4\nLine 5";
    const conflicted = threeWayMergeText(base, conflictLocal, conflictRemote);
    expect(conflicted.hasConflicts).toBe(true);
    expect(conflicted.conflictCount).toBe(1);
    expect(conflicted.merged).toContain("<<<<<<< local");
    expect(conflicted.merged).toContain("Line 3 local");
    expect(conflicted.merged).toContain("=======");
    expect(conflicted.merged).toContain("Line 3 remote");
    expect(conflicted.merged).toContain(">>>>>>> remote");
  });

  test("anchored comments survive prose edits above/below and sync across Y.Docs", () => {
    const docA = new Y.Doc();
    const docB = new Y.Doc();

    const file = "sections/_discussion.qmd";
    const initial = "# Discussion\n\nFirst paragraph.\n\nTarget sentence to review.\n\nFinal paragraph.";
    const yTextA = getOrCreateFileText(docA, file, initial);

    const targetIdx = initial.indexOf("Target sentence");
    const created = addAnchoredComment(docA, {
      file,
      startOffset: targetIdx,
      endOffset: targetIdx + "Target sentence".length,
      exactQuote: "Target sentence",
      body: "Can we clarify the confidence interval here?",
      author: { name: "Alice", color: "#2563eb", email: "alice@uni.edu" },
    });
    expect(created).not.toBeNull();

    // Sync docA -> docB
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA));

    // Bob replies and edits text ABOVE the anchored comment
    const reply = replyToAnchoredComment(docB, created!.id, {
      author: { name: "Bob", color: "#059669", email: "bob@uni.edu" },
      body: "Good catch, adding 90% CrI now.",
    });
    expect(reply).not.toBeNull();

    const yTextB = getOrCreateFileText(docB, file);
    applyTextDiffToYText(
      yTextB,
      "# Discussion\n\nAdded preface paragraph.\n\nFirst paragraph.\n\nTarget sentence to review.\n\nFinal paragraph.",
    );

    // Sync docB -> docA
    Y.applyUpdate(docA, Y.encodeStateAsUpdate(docB));

    const comments = listAnchoredComments(docA);
    expect(comments.length).toBe(1);
    expect(comments[0]!.replies?.length).toBe(1);
    expect(comments[0]!.replies![0]!.body).toContain("90% CrI");

    // Sticky anchor shifted down by 2 lines and still points at "Target sentence"!
    const resolved = resolveCommentRange(docA, comments[0]!);
    expect(resolved).not.toBeNull();
    expect(resolved!.collapsed).toBe(false);
    const currentText = yTextA.toString();
    expect(currentText.slice(resolved!.offsets.startOffset, resolved!.offsets.endOffset)).toBe(
      "Target sentence",
    );
    expect(resolved!.lines.startLine).toBe(7);

    // Deleting the commented text and inserting a new sentence collapses the comment
    // to a single zero-width pin at that spot rather than highlighting or expanding over new text.
    const delStart = currentText.indexOf("Target sentence");
    docA.transact(() => {
      yTextA.delete(delStart, "Target sentence".length);
      yTextA.insert(delStart, "Brand new replacement sentence.");
    });
    const afterDelete = resolveCommentRange(docA, comments[0]!);
    expect(afterDelete).not.toBeNull();
    expect(afterDelete!.collapsed).toBe(true);
    expect(afterDelete!.offsets.startOffset).toBe(delStart);
    expect(afterDelete!.offsets.endOffset).toBe(delStart);

    // Resolve and delete
    expect(setCommentResolved(docA, created!.id, true)).toBe(true);
    expect(listAnchoredComments(docA)[0]!.resolved).toBe(true);
    expect(deleteAnchoredComment(docA, created!.id)).toBe(true);
    expect(listAnchoredComments(docA).length).toBe(0);
  });
});
