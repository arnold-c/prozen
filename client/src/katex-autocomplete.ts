import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
  snippetCompletion,
} from "@codemirror/autocomplete";
import { isFenceClose, parseFenceOpen } from "@prozen/shared";

interface KatexSymbolDef {
  /** Command label shown in menu (e.g. `\\alpha`, `\\frac`) */
  label: string;
  /** Unicode preview or short description shown on the right */
  detail: string;
  /** Optional CM6 snippet template with `#{...}` placeholders */
  snippet?: string;
  /** Optional ranking boost */
  boost?: number;
}

const KATEX_MATH_DEFS: readonly KatexSymbolDef[] = [
  // --- Greek lowercase ---
  { label: "\\alpha", detail: "α" },
  { label: "\\beta", detail: "β" },
  { label: "\\gamma", detail: "γ" },
  { label: "\\delta", detail: "δ" },
  { label: "\\epsilon", detail: "ϵ" },
  { label: "\\varepsilon", detail: "ε" },
  { label: "\\zeta", detail: "ζ" },
  { label: "\\eta", detail: "η" },
  { label: "\\theta", detail: "θ" },
  { label: "\\vartheta", detail: "ϑ" },
  { label: "\\iota", detail: "ι" },
  { label: "\\kappa", detail: "κ" },
  { label: "\\lambda", detail: "λ" },
  { label: "\\mu", detail: "μ" },
  { label: "\\nu", detail: "ν" },
  { label: "\\xi", detail: "ξ" },
  { label: "\\pi", detail: "π" },
  { label: "\\rho", detail: "ρ" },
  { label: "\\varrho", detail: "ϱ" },
  { label: "\\sigma", detail: "σ" },
  { label: "\\tau", detail: "τ" },
  { label: "\\upsilon", detail: "υ" },
  { label: "\\phi", detail: "ϕ" },
  { label: "\\varphi", detail: "φ" },
  { label: "\\chi", detail: "χ" },
  { label: "\\psi", detail: "ψ" },
  { label: "\\omega", detail: "ω" },

  // --- Greek uppercase ---
  { label: "\\Gamma", detail: "Γ" },
  { label: "\\Delta", detail: "Δ" },
  { label: "\\Theta", detail: "Θ" },
  { label: "\\Lambda", detail: "Λ" },
  { label: "\\Xi", detail: "Ξ" },
  { label: "\\Pi", detail: "Π" },
  { label: "\\Sigma", detail: "Σ" },
  { label: "\\Phi", detail: "Φ" },
  { label: "\\Psi", detail: "Ψ" },
  { label: "\\Omega", detail: "Ω" },

  // --- Fractions, roots, binomials ---
  { label: "\\frac", detail: "a/b", snippet: "\\frac{#{1}}{#{2}}", boost: 3 },
  { label: "\\dfrac", detail: "display a/b", snippet: "\\dfrac{#{1}}{#{2}}" },
  { label: "\\tfrac", detail: "text a/b", snippet: "\\tfrac{#{1}}{#{2}}" },
  { label: "\\sqrt", detail: "√x", snippet: "\\sqrt{#{1}}", boost: 2 },
  { label: "\\binom", detail: "binomial", snippet: "\\binom{#{n}}{#{k}}" },

  // --- Big operators & limits ---
  { label: "\\sum", detail: "∑", boost: 2 },
  { label: "\\sum_{}^{}", detail: "∑ with limits", snippet: "\\sum_{#{i=1}}^{#{n}}" },
  { label: "\\prod", detail: "∏" },
  { label: "\\prod_{}^{}", detail: "∏ with limits", snippet: "\\prod_{#{i=1}}^{#{n}}" },
  { label: "\\int", detail: "∫", boost: 2 },
  { label: "\\int_{}^{}", detail: "∫ with bounds", snippet: "\\int_{#{a}}^{#{b}}" },
  { label: "\\iint", detail: "∬" },
  { label: "\\oint", detail: "∮" },
  { label: "\\lim", detail: "lim", snippet: "\\lim_{#{x \\to \\infty}}" },
  { label: "\\max", detail: "max" },
  { label: "\\min", detail: "min" },
  { label: "\\sup", detail: "sup" },
  { label: "\\inf", detail: "inf" },
  { label: "\\argmax", detail: "arg max", snippet: "\\operatorname*{arg\\,max}_{#{x}}" },
  { label: "\\argmin", detail: "arg min", snippet: "\\operatorname*{arg\\,min}_{#{x}}" },

  // --- Functions & calculus ---
  { label: "\\partial", detail: "∂", boost: 1 },
  { label: "\\nabla", detail: "∇" },
  { label: "\\infty", detail: "∞", boost: 1 },
  { label: "\\ell", detail: "ℓ" },
  { label: "\\exp", detail: "exp" },
  { label: "\\log", detail: "log" },
  { label: "\\ln", detail: "ln" },
  { label: "\\sin", detail: "sin" },
  { label: "\\cos", detail: "cos" },
  { label: "\\tan", detail: "tan" },
  { label: "\\det", detail: "det" },
  { label: "\\Pr", detail: "Pr" },

  // --- Math alphabets & text inside equations ---
  { label: "\\text", detail: "upright text", snippet: "\\text{#{text}}", boost: 2 },
  { label: "\\mathrm", detail: "roman", snippet: "\\mathrm{#{d}}" },
  { label: "\\mathbf", detail: "bold", snippet: "\\mathbf{#{x}}" },
  { label: "\\boldsymbol", detail: "bold symbol", snippet: "\\boldsymbol{#{x}}" },
  { label: "\\mathbb", detail: "blackboard (ℝ, 𝔼)", snippet: "\\mathbb{#{R}}", boost: 1 },
  { label: "\\mathcal", detail: "calligraphic (𝒩)", snippet: "\\mathcal{#{N}}" },
  { label: "\\operatorname", detail: "custom operator", snippet: "\\operatorname{#{op}}" },

  // --- Accents & decorations ---
  { label: "\\hat", detail: "x̂", snippet: "\\hat{#{x}}" },
  { label: "\\widehat", detail: "wide hat", snippet: "\\widehat{#{x}}" },
  { label: "\\bar", detail: "x̄", snippet: "\\bar{#{x}}" },
  { label: "\\overline", detail: "overline", snippet: "\\overline{#{x}}" },
  { label: "\\tilde", detail: "x̃", snippet: "\\tilde{#{x}}" },
  { label: "\\widetilde", detail: "wide tilde", snippet: "\\widetilde{#{x}}" },
  { label: "\\vec", detail: "x⃗", snippet: "\\vec{#{x}}" },
  { label: "\\dot", detail: "ẋ", snippet: "\\dot{#{x}}" },
  { label: "\\ddot", detail: "ẍ", snippet: "\\ddot{#{x}}" },
  { label: "\\underline", detail: "underline", snippet: "\\underline{#{x}}" },
  { label: "\\overbrace", detail: "overbrace", snippet: "\\overbrace{#{x}}^{#{label}}" },
  { label: "\\underbrace", detail: "underbrace", snippet: "\\underbrace{#{x}}_{#{label}}" },

  // --- Binary operators ---
  { label: "\\cdot", detail: "·", boost: 2 },
  { label: "\\times", detail: "×", boost: 1 },
  { label: "\\div", detail: "÷" },
  { label: "\\pm", detail: "±", boost: 1 },
  { label: "\\mp", detail: "∓" },
  { label: "\\circ", detail: "∘" },
  { label: "\\otimes", detail: "⊗" },
  { label: "\\oplus", detail: "⊕" },
  { label: "\\odot", detail: "⊙" },
  { label: "\\ast", detail: "∗" },
  { label: "\\star", detail: "⋆" },

  // --- Relations ---
  { label: "\\leq", detail: "≤", boost: 2 },
  { label: "\\geq", detail: "≥", boost: 2 },
  { label: "\\neq", detail: "≠", boost: 2 },
  { label: "\\approx", detail: "≈", boost: 2 },
  { label: "\\equiv", detail: "≡" },
  { label: "\\sim", detail: "∼", boost: 1 },
  { label: "\\simeq", detail: "≃" },
  { label: "\\cong", detail: "≅" },
  { label: "\\propto", detail: "∝" },
  { label: "\\ll", detail: "≪" },
  { label: "\\gg", detail: "≫" },
  { label: "\\perp", detail: "⊥" },
  { label: "\\parallel", detail: "∥" },
  { label: "\\mid", detail: "∣" },
  { label: "\\triangleq", detail: "≜" },

  // --- Set theory & logic ---
  { label: "\\in", detail: "∈", boost: 1 },
  { label: "\\notin", detail: "∉" },
  { label: "\\subset", detail: "⊂" },
  { label: "\\subseteq", detail: "⊆" },
  { label: "\\supset", detail: "⊃" },
  { label: "\\supseteq", detail: "⊇" },
  { label: "\\cup", detail: "∪" },
  { label: "\\cap", detail: "∩" },
  { label: "\\setminus", detail: "∖" },
  { label: "\\emptyset", detail: "∅" },
  { label: "\\varnothing", detail: "∅" },
  { label: "\\forall", detail: "∀" },
  { label: "\\exists", detail: "∃" },
  { label: "\\neg", detail: "¬" },
  { label: "\\land", detail: "∧" },
  { label: "\\lor", detail: "∨" },
  { label: "\\implies", detail: "⟹" },
  { label: "\\iff", detail: "⟺" },
  { label: "\\therefore", detail: "∴" },

  // --- Arrows & ellipses ---
  { label: "\\to", detail: "→", boost: 1 },
  { label: "\\rightarrow", detail: "→" },
  { label: "\\leftarrow", detail: "←" },
  { label: "\\leftrightarrow", detail: "↔" },
  { label: "\\Rightarrow", detail: "⇒" },
  { label: "\\Leftarrow", detail: "⇐" },
  { label: "\\Leftrightarrow", detail: "⇔" },
  { label: "\\mapsto", detail: "↦" },
  { label: "\\uparrow", detail: "↑" },
  { label: "\\downarrow", detail: "↓" },
  { label: "\\dots", detail: "…" },
  { label: "\\cdots", detail: "⋯" },
  { label: "\\ldots", detail: "…" },
  { label: "\\vdots", detail: "⋮" },
  { label: "\\ddots", detail: "⋱" },

  // --- Delimiters & spacing ---
  { label: "\\left(", detail: "auto ( )", snippet: "\\left( #{1} \\right)" },
  { label: "\\left[", detail: "auto [ ]", snippet: "\\left[ #{1} \\right]" },
  { label: "\\left\\{", detail: "auto { }", snippet: "\\left\\{ #{1} \\right\\}" },
  { label: "\\left|", detail: "auto | |", snippet: "\\left| #{1} \\right|" },
  { label: "\\left\\|", detail: "auto ‖ ‖", snippet: "\\left\\| #{1} \\right\\|" },
  { label: "\\langle", detail: "⟨" },
  { label: "\\rangle", detail: "⟩" },
  { label: "\\lfloor", detail: "⌊" },
  { label: "\\rfloor", detail: "⌋" },
  { label: "\\lceil", detail: "⌈" },
  { label: "\\rceil", detail: "⌉" },
  { label: "\\quad", detail: "1em space" },
  { label: "\\qquad", detail: "2em space" },

  // --- Equation environments ---
  {
    label: "\\begin{aligned}",
    detail: "aligned equations",
    snippet: "\\begin{aligned}\n  #{1} &= #{2} \\\\\n  #{3} &= #{4}\n\\end{aligned}",
  },
  {
    label: "\\begin{cases}",
    detail: "piecewise cases",
    snippet: "\\begin{cases}\n  #{1}, & #{2} \\\\\n  #{3}, & #{4}\n\\end{cases}",
  },
  {
    label: "\\begin{bmatrix}",
    detail: "[matrix]",
    snippet: "\\begin{bmatrix}\n  #{a} & #{b} \\\\\n  #{c} & #{d}\n\\end{bmatrix}",
  },
  {
    label: "\\begin{pmatrix}",
    detail: "(matrix)",
    snippet: "\\begin{pmatrix}\n  #{a} & #{b} \\\\\n  #{c} & #{d}\n\\end{pmatrix}",
  },
];

const KATEX_COMPLETIONS: readonly Completion[] = KATEX_MATH_DEFS.map((def) => {
  if (def.snippet) {
    return snippetCompletion(def.snippet, {
      label: def.label,
      type: "function",
      detail: def.detail,
      boost: def.boost,
    });
  }
  return {
    label: def.label,
    type: "keyword",
    detail: def.detail,
    boost: def.boost,
  };
});

/**
 * Determine whether character offset `pos` in `docText` lies inside a LaTeX math span
 * (`$...$` inline math or `$$...$$` display math), ignoring escaped `\$`, inline code
 * spans, and fenced code blocks.
 */
export function isCursorInMathSpan(docText: string, pos: number): boolean {
  const limit = Math.max(0, Math.min(pos, docText.length));
  let mode: "none" | "inline" | "display" = "none";
  let inlineCodeFenceLen = 0;
  let activeCodeFence: { fenceChar: "`" | "~"; fenceLen: number } | null = null;
  let lineStart = 0;

  let i = 0;
  while (i < limit) {
    // Track fenced code blocks at start of each line
    if (i === lineStart) {
      const nlIdx = docText.indexOf("\n", lineStart);
      const lineEnd = nlIdx === -1 ? docText.length : nlIdx;
      const lineText = docText.slice(lineStart, lineEnd);

      if (activeCodeFence) {
        if (isFenceClose(lineText, activeCodeFence.fenceChar, activeCodeFence.fenceLen)) {
          activeCodeFence = null;
        }
        i = lineEnd + 1;
        lineStart = i;
        continue;
      }

      if (mode === "none" && inlineCodeFenceLen === 0) {
        const fence = parseFenceOpen(lineText);
        if (fence) {
          activeCodeFence = { fenceChar: fence.fenceChar, fenceLen: fence.fenceLen };
          i = lineEnd + 1;
          lineStart = i;
          continue;
        }
      }

      // Blank line terminates unclosed inline `$` math
      if (mode === "inline" && lineText.trim() === "") {
        mode = "none";
      }
    }

    const ch = docText[i]!;

    if (ch === "\n") {
      i++;
      lineStart = i;
      continue;
    }

    // Inline code backticks outside math
    if (mode === "none" && ch === "`") {
      let run = 0;
      while (i + run < limit && docText[i + run] === "`") run++;
      if (inlineCodeFenceLen === 0) {
        inlineCodeFenceLen = run;
      } else if (run === inlineCodeFenceLen) {
        inlineCodeFenceLen = 0;
      }
      i += run;
      continue;
    }

    if (inlineCodeFenceLen > 0) {
      i++;
      continue;
    }

    // Escaped dollar `\$` does not toggle math mode
    if (ch === "\\" && docText[i + 1] === "$") {
      i += 2;
      continue;
    }

    if (ch === "$") {
      if (docText[i + 1] === "$") {
        // Need both `$` chars strictly before `limit` to enter/exit display math
        if (i + 2 <= limit) {
          if (mode === "display") {
            mode = "none";
          } else if (mode === "none") {
            mode = "display";
          }
          i += 2;
          continue;
        }
        // Cursor is right between the two `$` chars of `$$`
        return false;
      }

      if (mode === "none") {
        // Opening `$` cannot be followed by whitespace (avoids currency like "$ 5")
        const nextCh = docText[i + 1];
        if (nextCh !== " " && nextCh !== "\t" && nextCh !== "\n") {
          mode = "inline";
        }
      } else if (mode === "inline") {
        // Closing `$` cannot be preceded by whitespace or followed by a digit
        const prevCh = docText[i - 1];
        const nextCh = docText[i + 1];
        if (
          prevCh !== " " &&
          prevCh !== "\t" &&
          !(nextCh && nextCh >= "0" && nextCh <= "9")
        ) {
          mode = "none";
        }
      }
      i++;
      continue;
    }

    i++;
  }

  return mode !== "none";
}

/**
 * CodeMirror 6 `CompletionSource` for KaTeX equation commands & symbols (`\alpha`,
 * `\frac`, `\sum`, `\approx`, `\begin{aligned}`, etc.) active strictly inside
 * `$...$` and `$$...$$` math spans.
 */
export const katexMathCompletionSource: CompletionSource = (
  context: CompletionContext,
): CompletionResult | null => {
  const line = context.state.doc.lineAt(context.pos);
  const col = context.pos - line.from;
  const lineBefore = line.text.slice(0, col);

  // Match `\cmd` (or `\begin{...`), but do NOT trigger on `\\` (LaTeX row break)
  const match = /(?:^|[^\\])(\\[a-zA-Z]*(?:\{[a-zA-Z]*)?)$/.exec(lineBefore);
  if (!match) return null;

  const token = match[1]!;
  // Require at least 1 letter after `\` when auto-typing (allow bare `\` on explicit Ctrl+Space)
  if (!context.explicit && token.length < 2) return null;

  const docText = context.state.doc.toString();
  if (!isCursorInMathSpan(docText, context.pos)) return null;

  const from = context.pos - token.length;
  return {
    from,
    options: KATEX_COMPLETIONS,
    validFor: /^\\[a-zA-Z]*(?:\{[a-zA-Z]*)?$/,
  };
};
