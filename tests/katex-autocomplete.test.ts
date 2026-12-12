import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { Y, awarenessProtocol, getOrCreateFileText } from "@prozen/shared";
import { evaluateCompletionSources } from "../client/src/autocomplete.ts";
import { ProzenBlockEditor } from "../client/src/editor.ts";
import {
  isCursorInMathSpan,
  katexMathCompletionSource,
} from "../client/src/katex-autocomplete.ts";

async function withHappyDom<T>(fn: (win: Window) => Promise<T> | T): Promise<T> {
  const win = new Window();
  const keys = [
    "window",
    "Window",
    "document",
    "Document",
    "Node",
    "Element",
    "HTMLElement",
    "HTMLDivElement",
    "HTMLSpanElement",
    "HTMLButtonElement",
    "Text",
    "Range",
    "Selection",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "KeyboardEvent",
    "MouseEvent",
    "Event",
  ] as const;

  const prev: Record<string, unknown> = {};
  for (const k of keys) {
    prev[k] = (globalThis as Record<string, unknown>)[k];
    (globalThis as Record<string, unknown>)[k] = (win as unknown as Record<string, unknown>)[k];
  }
  try {
    return await fn(win);
  } finally {
    for (const k of keys) {
      (globalThis as Record<string, unknown>)[k] = prev[k];
    }
    win.close();
  }
}

describe("KaTeX math commands & symbols autocomplete", () => {
  test("isCursorInMathSpan accurately detects inline and display math vs prose/code/currency", () => {
    // Inline math (closed and unclosed while actively typing)
    expect(isCursorInMathSpan("Value $\\alpha$", 10)).toBe(true);
    expect(isCursorInMathSpan("Value $\\al", 10)).toBe(true);
    expect(isCursorInMathSpan("Value $\\alpha$ after", 17)).toBe(false);
    expect(isCursorInMathSpan("Before $\\alpha$", 4)).toBe(false);

    // Display math (single-line and multi-line)
    expect(isCursorInMathSpan("$$\\frac{a}{b}$$", 6)).toBe(true);
    expect(isCursorInMathSpan("$$\n  \\sum_{i=1}^n x_i\n$$", 10)).toBe(true);
    expect(isCursorInMathSpan("$$\n  \\al", 8)).toBe(true);
    expect(isCursorInMathSpan("$$x + y$$\nOutside \\al", 18)).toBe(false);

    // Escaped dollar, currency with space, inline code, and fenced code blocks
    expect(isCursorInMathSpan("Costs \\$5 and \\al", 17)).toBe(false);
    expect(isCursorInMathSpan("Price is $ 5 and \\al", 20)).toBe(false);
    expect(isCursorInMathSpan("Code `$\\al`", 10)).toBe(false);
    expect(isCursorInMathSpan("```latex\n$$\\al$$\n```", 14)).toBe(false);
  });

  test("triggers KaTeX math completions inside equations and ignores prose and row breaks (\\\\)", () => {
    // Inline math
    const inlineRes = evaluateCompletionSources([katexMathCompletionSource], "Let $\\al", 8, false);
    expect(inlineRes).not.toBeNull();
    expect(inlineRes!.from).toBe(5);
    const alpha = inlineRes!.options.find((o) => o.label === "\\alpha");
    expect(alpha?.detail).toBe("α");

    // Display math with fraction & environment commands
    const displayRes = evaluateCompletionSources(
      [katexMathCompletionSource],
      "$$\n\\fr\n$$",
      6,
      false,
    );
    expect(displayRes).not.toBeNull();
    expect(displayRes!.options.map((o) => o.label)).toContain("\\frac");
    expect(displayRes!.options.map((o) => o.label)).toContain("\\begin{aligned}");
    expect(displayRes!.options.map((o) => o.label)).toContain("\\begin{cases}");
    expect(displayRes!.options.map((o) => o.label)).toContain("\\approx");
    expect(displayRes!.options.map((o) => o.label)).toContain("\\sum");

    // Bare `\` requires explicit trigger (does not fire eagerly on typing `\`)
    expect(evaluateCompletionSources([katexMathCompletionSource], "$\\", 2, false)).toBeNull();
    expect(evaluateCompletionSources([katexMathCompletionSource], "$\\", 2, true)).not.toBeNull();

    // Row break `\\` inside aligned environment must NOT trigger
    expect(
      evaluateCompletionSources([katexMathCompletionSource], "$$a &= b \\\\", 11, true),
    ).toBeNull();

    // Outside math must NOT trigger
    expect(
      evaluateCompletionSources([katexMathCompletionSource], "Plain text \\alpha", 17, true),
    ).toBeNull();
  });

  test("ProzenBlockEditor accepts KaTeX snippet completion and supports Tab placeholder jumping", async () => {
    await withHappyDom(async (win) => {
      const doc = new Y.Doc();
      const yText = getOrCreateFileText(doc, "paper.qmd", "$$\\fr$$");
      const awareness = new awarenessProtocol.Awareness(doc);

      const editor = new ProzenBlockEditor({
        doc,
        awareness,
        file: "paper.qmd",
        yText,
        startLine: 1,
        endLine: 2,
        layout: "split",
        user: { name: "Tester", color: "#2563eb" },
        initialCursor: 5, // right after `\fr` inside `$$\fr$$`
        onRangeChange: () => {},
        onToggleLayout: () => {},
        onClose: () => {},
      });
      document.body.appendChild(editor.rootEl);

      const waitForActive = async () => {
        for (let i = 0; i < 40; i++) {
          if (editor.getAutocompleteStatus() === "active") return;
          await Bun.sleep(10);
        }
      };

      try {
        editor.startAutocomplete();
        await waitForActive();
        expect(editor.getAutocompleteStatus()).toBe("active");

        // Accept `\frac` snippet -> inserts empty braces with cursor inside numerator `{}`
        expect(editor.acceptAutocomplete()).toBe(true);
        expect(editor.getSliceText()).toBe("$$\\frac{}{}$$");

        // Cursor sits inside the first `{}` (numerator)
        const firstSnap = editor.getCursorSnapshot();
        expect(firstSnap.anchor).toBe(8);
        expect(firstSnap.head).toBe(8);

        // Tab jumps to the second `{}` (denominator)
        editor.getContentDOM().dispatchEvent(
          new win.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }) as unknown as Event,
        );
        const secondSnap = editor.getCursorSnapshot();
        expect(secondSnap.anchor).toBe(10);
        expect(secondSnap.head).toBe(10);
      } finally {
        editor.destroy();
      }
    });
  });
});
