import {
  type CompletionSource,
  acceptCompletion,
  autocompletion,
  clearSnippet,
  closeCompletion,
  completionKeymap,
  completionStatus,
  nextSnippetField,
  prevSnippetField,
  startCompletion,
} from "@codemirror/autocomplete";
import { defaultKeymap, indentWithTab } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import {
  Annotation,
  EditorSelection,
  EditorState,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
  keymap,
  tooltips,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import {
  type EditLayoutMode,
  type PreviewManifest,
  type ProzenAwarenessState,
  type ProzenUserIdentity,
  type SliceAnchors,
  MARKERS,
  Y,
  arrayToRelPos,
  awarenessProtocol,
  createSliceAnchors,
  lineRangeToOffsets,
  offsetsToLineRange,
  relPosToArray,
  resolveSliceAnchors,
  scanInlineExecutions,
} from "@prozen/shared";
import { createProzenCompletionSources } from "./autocomplete.ts";
import { katexMathCompletionSource } from "./katex-autocomplete.ts";
import type { EditorCursorSnapshot } from "./preview-cursor.ts";

export const LOCAL_EDIT_ORIGIN = Symbol("prozen:local-block-edit");

const EXTERNAL_SYNC_ANNOTATION = Annotation.define<boolean>();

interface RemoteCursorInfo {
  name: string;
  color: string;
  anchor: number;
  head: number;
}

const setRemoteCursorsEffect = StateEffect.define<RemoteCursorInfo[]>();

class RemoteCaretWidget extends WidgetType {
  constructor(
    private readonly name: string,
    private readonly color: string,
  ) {
    super();
  }

  override eq(other: RemoteCaretWidget): boolean {
    return this.name === other.name && this.color === other.color;
  }

  override toDOM(): HTMLElement {
    const caret = document.createElement("span");
    caret.className = "cm-prozen-remote-caret";
    caret.style.borderLeftColor = this.color;

    const label = document.createElement("span");
    label.className = "cm-prozen-remote-label";
    label.style.backgroundColor = this.color;
    label.textContent = this.name;
    caret.appendChild(label);
    return caret;
  }
}

const remoteCursorsField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decos, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setRemoteCursorsEffect)) {
        const docLen = tr.state.doc.length;
        const ranges: Array<{ from: number; to: number; deco: Decoration }> = [];
        for (const c of eff.value) {
          const from = Math.max(0, Math.min(docLen, Math.min(c.anchor, c.head)));
          const to = Math.max(0, Math.min(docLen, Math.max(c.anchor, c.head)));
          if (to > from) {
            ranges.push({
              from,
              to,
              deco: Decoration.mark({
                class: "cm-prozen-remote-selection",
                attributes: { style: `background-color: ${c.color}28;` },
              }),
            });
          }
          const head = Math.max(0, Math.min(docLen, c.head));
          ranges.push({
            from: head,
            to: head,
            deco: Decoration.widget({
              widget: new RemoteCaretWidget(c.name, c.color),
              side: 1,
            }),
          });
        }
        ranges.sort((a, b) => a.from - b.from || a.to - b.to);
        const builder = new RangeSetBuilder<Decoration>();
        for (const r of ranges) {
          builder.add(r.from, r.to, r.deco);
        }
        return builder.finish();
      }
    }
    return decos.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

/**
 * Lightweight Quarto-specific inline decoration highlighter so inline computations
 * (`` `{julia} ...` ``), citations (`[@key]`), cross-refs (`@fig-...`), and `$math$`
 * stand out clearly while editing raw Markdown.
 */
function buildQuartoDecorations(view: EditorView, allowBareR: boolean): DecorationSet {
  const docText = view.state.doc.toString();
  const ranges: Array<{ from: number; to: number; cls: string }> = [];

  // 1. Inline executable expressions
  const inlines = scanInlineExecutions(docText, { allowBareR });
  for (const m of inlines) {
    ranges.push({ from: m.start, to: m.end, cls: "cm-prozen-inline-code" });
  }

  // 2. Citations & cross-references
  const citeRe = /\[[^\]]*?-?@[a-zA-Z0-9_][a-zA-Z0-9_:.#$%&+?<>~/-]*[^\]]*\]|(?:^|(?<=[\s(\[{;,]))-?@(?:fig|tbl|eq|sec|lst|thm|lem|cor|prp|cnj|def|exm|exr)-[a-zA-Z0-9_-]+/g;
  let cm: RegExpExecArray | null;
  while ((cm = citeRe.exec(docText)) !== null) {
    const start = cm.index;
    const end = start + cm[0].length;
    if (!ranges.some((r) => start < r.to && end > r.from)) {
      ranges.push({ from: start, to: end, cls: "cm-prozen-ref" });
    }
  }

  // 3. Inline & display math
  const mathRe = /\$\$[\s\S]+?\$\$|\$(?!\s)(?:\\.|[^$\\\n])+(?<!\s)\$(?![0-9])/g;
  let mm: RegExpExecArray | null;
  while ((mm = mathRe.exec(docText)) !== null) {
    const start = mm.index;
    const end = start + mm[0].length;
    if (!ranges.some((r) => start < r.to && end > r.from)) {
      ranges.push({ from: start, to: end, cls: "cm-prozen-math" });
    }
  }

  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  let lastEnd = 0;
  for (const r of ranges) {
    if (r.from < lastEnd) continue;
    builder.add(r.from, r.to, Decoration.mark({ class: r.cls }));
    lastEnd = r.to;
  }
  return builder.finish();
}

function quartoHighlighterExtension(allowBareR: boolean) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildQuartoDecorations(view, allowBareR);
      }
      update(update: ViewUpdate) {
        if (update.docChanged) {
          this.decorations = buildQuartoDecorations(update.view, allowBareR);
        }
      }
    },
    {
      decorations: (v) => v.decorations,
    },
  );
}

const markdownHighlightStyle = HighlightStyle.define([
  { tag: tags.heading, fontWeight: "700", color: "var(--prozen-cm-heading, #1d4ed8)" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.link, color: "var(--prozen-cm-link, #0284c7)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--prozen-cm-url, #64748b)" },
  { tag: tags.monospace, color: "var(--prozen-cm-code, #b45309)" },
  { tag: tags.quote, color: "var(--prozen-cm-quote, #4b5563)", fontStyle: "italic" },
  { tag: tags.processingInstruction, color: "var(--prozen-cm-meta, #64748b)" },
  { tag: tags.meta, color: "var(--prozen-cm-meta, #64748b)" },
]);

const editorBaseTheme = EditorView.theme({
  "&": {
    fontSize: "0.92rem",
    backgroundColor: "transparent",
    color: "inherit",
  },
  ".cm-scroller": {
    fontFamily:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace',
    lineHeight: "1.6",
    overflowX: "hidden",
  },
  ".cm-content": {
    padding: "10px 12px",
    caretColor: "var(--prozen-cm-caret, #2563eb)",
  },
  ".cm-line": {
    padding: "0",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-selectionBackground, ::selection": {
    backgroundColor: "rgba(37, 99, 235, 0.2) !important",
  },
});

export interface BlockEditorOptions {
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  file: string;
  yText: Y.Text;
  startLine: number;
  endLine: number;
  layout: EditLayoutMode;
  allowBareR?: boolean;
  getManifest?: () => PreviewManifest | null;
  extraCompletionSources?: CompletionSource[];
  user: ProzenUserIdentity;
  initialCursor?: "start" | "end" | number;
  onRangeChange: (range: { startLine: number; endLine: number; isEmpty: boolean }) => void;
  onCursorChange?: (snapshot: EditorCursorSnapshot) => void;
  onDocEdit?: () => void;
  onToggleLayout: (next: EditLayoutMode) => void;
  onClose: () => void;
  onNavigateSibling?: (direction: "prev" | "next") => void;
}

/**
 * Compute minimal common prefix/suffix change between two strings so CM6 preserves
 * untouched lines and highlighting when applying remote Yjs updates.
 */
function minimalStringChange(
  prev: string,
  next: string,
): { from: number; to: number; insert: string } | null {
  if (prev === next) return null;
  let start = 0;
  const minLen = Math.min(prev.length, next.length);
  while (start < minLen && prev.charCodeAt(start) === next.charCodeAt(start)) {
    start++;
  }
  let prevEnd = prev.length;
  let nextEnd = next.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prev.charCodeAt(prevEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    prevEnd--;
    nextEnd--;
  }
  return {
    from: start,
    to: prevEnd,
    insert: next.slice(start, nextEnd),
  };
}

/**
 * Inline raw-Markdown block editor backed by CodeMirror 6 and bound directly to a
 * sticky Y.RelativePosition slice of a file's Y.Text.
 *
 * - Supports live horizontal split (MD above rendered preview), vertical split
 *   (MD beside rendered preview), or MD-only mode.
 * - Preserves CRDT undo/redo via Y.UndoManager even across concurrent remote edits.
 * - Publishes and renders live Yjs Awareness cursors (multi-user ready).
 */
export class ProzenBlockEditor {
  public readonly rootEl: HTMLDivElement;
  public readonly file: string;

  private readonly doc: Y.Doc;
  private readonly awareness: awarenessProtocol.Awareness;
  private readonly yText: Y.Text;
  private readonly anchors: SliceAnchors;
  private readonly undoManager: Y.UndoManager;
  private readonly view: EditorView;

  private readonly metaEl: HTMLSpanElement;
  private readonly splitHBtn: HTMLButtonElement;
  private readonly splitVBtn: HTMLButtonElement;
  private readonly sourceBtn: HTMLButtonElement;
  private readonly previewHintEl: HTMLDivElement;

  private layout: EditLayoutMode;
  private user: ProzenUserIdentity;
  private currentRange: { startLine: number; endLine: number; isEmpty: boolean };
  private lastAnchorRel: Y.RelativePosition | null = null;
  private lastHeadRel: Y.RelativePosition | null = null;
  private previewDrivenFocus = false;
  private destroyed = false;

  private readonly onRangeChange: BlockEditorOptions["onRangeChange"];
  private readonly onCursorChange?: BlockEditorOptions["onCursorChange"];
  private readonly onDocEdit?: BlockEditorOptions["onDocEdit"];
  private readonly onToggleLayout: BlockEditorOptions["onToggleLayout"];
  private readonly onClose: BlockEditorOptions["onClose"];
  private readonly onNavigateSibling?: BlockEditorOptions["onNavigateSibling"];

  constructor(options: BlockEditorOptions) {
    this.doc = options.doc;
    this.awareness = options.awareness;
    this.file = options.file;
    this.yText = options.yText;
    this.layout = options.layout;
    this.user = options.user;
    this.onRangeChange = options.onRangeChange;
    this.onCursorChange = options.onCursorChange;
    this.onDocEdit = options.onDocEdit;
    this.onToggleLayout = options.onToggleLayout;
    this.onClose = options.onClose;
    this.onNavigateSibling = options.onNavigateSibling;

    const fullText = this.yText.toString();
    const { startOffset, endOffset } = lineRangeToOffsets(
      fullText,
      options.startLine,
      options.endLine,
    );
    this.anchors = createSliceAnchors(this.yText, startOffset, endOffset);
    this.undoManager = new Y.UndoManager(this.yText, {
      trackedOrigins: new Set([LOCAL_EDIT_ORIGIN]),
      captureTimeout: 400,
    });

    const initialSlice = fullText.slice(startOffset, endOffset);
    const initialLineRange = offsetsToLineRange(fullText, startOffset, endOffset);
    this.currentRange = {
      startLine: initialLineRange.startLine,
      endLine: initialLineRange.endLine,
      isEmpty: startOffset === endOffset,
    };

    // Build wrapper chrome
    this.rootEl = document.createElement("div");
    this.rootEl.id = MARKERS.editorSlotId;
    this.rootEl.className = "prozen-editor-slot";

    const card = document.createElement("div");
    card.className = "prozen-block-editor";
    card.innerHTML = `
      <div class="prozen-editor-toolbar">
        <span class="prozen-editor-meta"></span>
        <span class="prozen-editor-actions">
          <span class="prozen-seg" role="group" aria-label="Editor layout">
            <button type="button" class="prozen-seg-btn" data-layout="split" title="Horizontal split: show Markdown editor above rendered block" aria-label="Horizontal split">H-Split</button>
            <button type="button" class="prozen-seg-btn" data-layout="split-vertical" title="Vertical split: show Markdown editor beside rendered block" aria-label="Vertical split">V-Split</button>
            <button type="button" class="prozen-seg-btn" data-layout="source" title="Show only the Markdown block while editing" aria-label="MD only">MD only</button>
          </span>
          <button type="button" class="prozen-editor-done-btn" title="Finish editing (Esc or Cmd/Ctrl+Enter)">Done</button>
        </span>
      </div>
      <div class="prozen-editor-mount"></div>
      <div class="prozen-editor-split-bar"><span>Live rendered preview</span></div>
    `;

    this.metaEl = card.querySelector<HTMLSpanElement>(".prozen-editor-meta")!;
    this.splitHBtn = card.querySelector<HTMLButtonElement>('[data-layout="split"]')!;
    this.splitVBtn = card.querySelector<HTMLButtonElement>('[data-layout="split-vertical"]')!;
    this.sourceBtn = card.querySelector<HTMLButtonElement>('[data-layout="source"]')!;
    this.previewHintEl = card.querySelector<HTMLDivElement>(".prozen-editor-split-bar")!;
    const doneBtn = card.querySelector<HTMLButtonElement>(".prozen-editor-done-btn")!;
    const mountEl = card.querySelector<HTMLDivElement>(".prozen-editor-mount")!;

    this.splitHBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.onToggleLayout("split");
      this.focus();
    });
    this.splitVBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.onToggleLayout("split-vertical");
      this.focus();
    });
    this.sourceBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.onToggleLayout("source");
      this.focus();
    });
    doneBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.onClose();
    });

    this.rootEl.appendChild(card);
    this.rootEl.addEventListener("mousedown", () => {
      this.previewDrivenFocus = false;
    });
    this.updateToolbarUI();

    const initialCursorPos =
      typeof options.initialCursor === "number"
        ? Math.max(0, Math.min(initialSlice.length, options.initialCursor))
        : options.initialCursor === "start"
          ? 0
          : initialSlice.length;

    const completionSources: CompletionSource[] = [
      ...createProzenCompletionSources({
        doc: this.doc,
        currentFile: this.file,
        getManifest: options.getManifest ?? (() => null),
      }),
      katexMathCompletionSource,
      ...(options.extraCompletionSources ?? []),
    ];

    const autocompleteKeymap = Prec.highest(
      keymap.of([
        ...completionKeymap,
        {
          key: "Tab",
          run: (view) => acceptCompletion(view) || nextSnippetField(view),
        },
        {
          key: "Shift-Tab",
          run: prevSnippetField,
        },
      ]),
    );

    const customKeymap = keymap.of([
      {
        key: "Escape",
        run: (view) => {
          if (completionStatus(view.state) !== null) {
            return closeCompletion(view);
          }
          if (clearSnippet(view)) {
            return true;
          }
          this.onClose();
          return true;
        },
      },
      {
        key: "Mod-Enter",
        run: () => {
          this.onClose();
          return true;
        },
      },
      {
        key: "Mod-z",
        run: () => {
          this.undoManager.undo();
          return true;
        },
      },
      {
        key: "Mod-Shift-z",
        mac: "Mod-Shift-z",
        run: () => {
          this.undoManager.redo();
          return true;
        },
      },
      {
        key: "Mod-y",
        run: () => {
          this.undoManager.redo();
          return true;
        },
      },
      {
        key: "ArrowUp",
        run: (view) => {
          if (completionStatus(view.state) !== null) return false;
          const sel = view.state.selection.main;
          if (sel.empty && sel.head === 0 && this.onNavigateSibling) {
            this.onNavigateSibling("prev");
            return true;
          }
          return false;
        },
      },
      {
        key: "ArrowDown",
        run: (view) => {
          if (completionStatus(view.state) !== null) return false;
          const sel = view.state.selection.main;
          if (sel.empty && sel.head === view.state.doc.length && this.onNavigateSibling) {
            this.onNavigateSibling("next");
            return true;
          }
          return false;
        },
      },
      indentWithTab,
    ]);

    const tooltipParentExt =
      typeof document !== "undefined" && document.body
        ? [tooltips({ parent: document.body })]
        : [];

    const state = EditorState.create({
      doc: initialSlice,
      selection: EditorSelection.cursor(initialCursorPos),
      extensions: [
        autocompleteKeymap,
        customKeymap,
        keymap.of(defaultKeymap),
        markdown(),
        autocompletion({
          override: completionSources,
          defaultKeymap: false,
          activateOnTyping: true,
          activateOnTypingDelay: 40,
          interactionDelay: 0,
          maxRenderedOptions: 40,
        }),
        ...tooltipParentExt,
        syntaxHighlighting(markdownHighlightStyle),
        quartoHighlighterExtension(Boolean(options.allowBareR)),
        remoteCursorsField,
        EditorView.lineWrapping,
        editorBaseTheme,
        EditorView.scrollHandler.of(() => this.shouldSuppressEditorScroll()),
        EditorView.updateListener.of((update) => this.handleCmUpdate(update)),
      ],
    });

    this.view = new EditorView({
      state,
      parent: mountEl,
    });

    this.recordLocalCursorAnchors(startOffset, initialCursorPos, initialCursorPos);
    this.publishAwareness(startOffset, endOffset, initialCursorPos, initialCursorPos);

    this.yText.observe(this.handleYTextChange);
    this.awareness.on("change", this.handleAwarenessChange);
    this.refreshRemoteCursors();
  }

  public getRange(): { startLine: number; endLine: number; isEmpty: boolean } {
    const resolved = resolveSliceAnchors(this.doc, this.yText, this.anchors);
    if (resolved) {
      const fullText = this.yText.toString();
      const lr = offsetsToLineRange(fullText, resolved.startOffset, resolved.endOffset);
      this.currentRange = {
        startLine: lr.startLine,
        endLine: lr.endLine,
        isEmpty: resolved.startOffset === resolved.endOffset,
      };
      this.updateToolbarUI();
    }
    return { ...this.currentRange };
  }

  public getCursorSnapshot(): EditorCursorSnapshot {
    const range = this.getRange();
    const sel = this.view.state.selection.main;
    return {
      file: this.file,
      sliceText: this.view.state.doc.toString(),
      startLine: range.startLine,
      endLine: range.endLine,
      isEmpty: range.isEmpty,
      anchor: sel.anchor,
      head: sel.head,
    };
  }

  public setSelection(
    anchor: number,
    head: number = anchor,
    options?: { fromPreview?: boolean },
  ): void {
    if (this.destroyed) return;
    if (options?.fromPreview) {
      this.previewDrivenFocus = true;
    }
    const len = this.view.state.doc.length;
    const a = Math.max(0, Math.min(len, anchor));
    const h = Math.max(0, Math.min(len, head));
    this.view.dispatch({
      selection: EditorSelection.range(a, h),
    });
  }

  public getText(): string {
    return this.view.state.doc.toString();
  }

  public replaceRange(from: number, to: number, insert: string): void {
    if (this.destroyed) return;
    const len = this.view.state.doc.length;
    const a = Math.max(0, Math.min(len, from));
    const b = Math.max(a, Math.min(len, to));
    this.previewDrivenFocus = true;
    this.view.dispatch({
      changes: { from: a, to: b, insert },
      selection: EditorSelection.cursor(a + insert.length),
    });
  }

  public setLayout(layout: EditLayoutMode): void {
    this.layout = layout;
    this.updateToolbarUI();
  }

  public startAutocomplete(): boolean {
    if (this.destroyed) return false;
    return startCompletion(this.view);
  }

  public acceptAutocomplete(): boolean {
    if (this.destroyed) return false;
    return acceptCompletion(this.view);
  }

  public getAutocompleteStatus(): "active" | "pending" | null {
    if (this.destroyed) return null;
    return completionStatus(this.view.state);
  }

  public getContentDOM(): HTMLElement {
    return this.view.contentDOM;
  }

  public getSliceText(): string {
    return this.view.state.doc.toString();
  }

  public setUser(user: ProzenUserIdentity): void {
    this.user = user;
    const range = resolveSliceAnchors(this.doc, this.yText, this.anchors);
    if (range) {
      const sel = this.view.state.selection.main;
      this.publishAwareness(range.startOffset, range.endOffset, sel.anchor, sel.head);
    }
  }

  public focus(options?: { preventScroll?: boolean; sync?: boolean }): void {
    if (this.destroyed) return;
    const preventScroll = Boolean(options?.preventScroll);
    if (preventScroll) {
      this.previewDrivenFocus = true;
    }
    const applyFocus = () => {
      if (this.destroyed) return;
      if (preventScroll) {
        try {
          this.view.contentDOM.focus({ preventScroll: true });
        } catch {
          this.view.focus();
        }
      } else {
        this.view.focus();
      }
    };
    if (options?.sync && this.view.contentDOM.isConnected) {
      applyFocus();
    } else {
      requestAnimationFrame(applyFocus);
    }
  }

  private shouldSuppressEditorScroll(): boolean {
    if (this.previewDrivenFocus) return true;
    if (typeof window === "undefined" || typeof this.rootEl.getBoundingClientRect !== "function") {
      return false;
    }
    const rect = this.rootEl.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    return rect.bottom <= 0 || rect.top >= window.innerHeight;
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    this.yText.unobserve(this.handleYTextChange);
    this.awareness.off("change", this.handleAwarenessChange);
    this.undoManager.destroy();
    this.view.destroy();

    const prevState = (this.awareness.getLocalState() ?? {}) as ProzenAwarenessState;
    this.awareness.setLocalState({
      ...prevState,
      user: this.user,
      editing: null,
    });
  }

  private updateToolbarUI(): void {
    const { startLine, endLine } = this.currentRange;
    const inclusiveEnd = Math.max(startLine, endLine - 1);
    const lineLabel =
      inclusiveEnd > startLine ? `L${startLine}–${inclusiveEnd}` : `L${startLine}`;
    this.metaEl.textContent = `${this.file} · ${lineLabel}`;
    this.splitHBtn.classList.toggle("active", this.layout === "split");
    this.splitVBtn.classList.toggle("active", this.layout === "split-vertical");
    this.sourceBtn.classList.toggle("active", this.layout === "source");
    this.previewHintEl.style.display = this.layout === "split" ? "" : "none";
  }

  private recordLocalCursorAnchors(
    sliceStartOffset: number,
    anchorInSlice: number,
    headInSlice: number,
  ): void {
    const len = this.yText.length;
    const absAnchor = Math.max(0, Math.min(len, sliceStartOffset + anchorInSlice));
    const absHead = Math.max(0, Math.min(len, sliceStartOffset + headInSlice));
    this.lastAnchorRel = Y.createRelativePositionFromTypeIndex(this.yText, absAnchor, 0);
    this.lastHeadRel = Y.createRelativePositionFromTypeIndex(this.yText, absHead, 0);
  }

  private publishAwareness(
    sliceStartOffset: number,
    sliceEndOffset: number,
    anchorInSlice: number,
    headInSlice: number,
  ): void {
    const len = this.yText.length;
    const absAnchor = Math.max(0, Math.min(len, sliceStartOffset + anchorInSlice));
    const absHead = Math.max(0, Math.min(len, sliceStartOffset + headInSlice));
    const anchorRel = Y.createRelativePositionFromTypeIndex(this.yText, absAnchor, 0);
    const headRel = Y.createRelativePositionFromTypeIndex(this.yText, absHead, 0);

    const state: ProzenAwarenessState = {
      user: this.user,
      editing: {
        file: this.file,
        startLine: this.currentRange.startLine,
        endLine: this.currentRange.endLine,
        startRel: relPosToArray(this.anchors.startRel),
        endRel: relPosToArray(this.anchors.endRel),
        anchorRel: relPosToArray(anchorRel),
        headRel: relPosToArray(headRel),
      },
    };
    this.awareness.setLocalState(state);
  }

  private handleCmUpdate(update: ViewUpdate): void {
    if (this.destroyed) return;
    const isExternal = update.transactions.some((tr) => tr.annotation(EXTERNAL_SYNC_ANNOTATION));
    if (isExternal) return;

    const range = resolveSliceAnchors(this.doc, this.yText, this.anchors);
    if (!range) return;

    if (update.docChanged) {
      let delta = 0;
      this.doc.transact(() => {
        update.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
          const delLen = toA - fromA;
          const pos = range.startOffset + fromA + delta;
          if (delLen > 0) {
            this.yText.delete(pos, delLen);
          }
          const insText = inserted.toString();
          if (insText.length > 0) {
            this.yText.insert(pos, insText);
          }
          delta += insText.length - delLen;
        });
      }, LOCAL_EDIT_ORIGIN);

      const nextRange = resolveSliceAnchors(this.doc, this.yText, this.anchors);
      if (nextRange) {
        const fullText = this.yText.toString();
        const lineRange = offsetsToLineRange(fullText, nextRange.startOffset, nextRange.endOffset);
        const nextState = {
          startLine: lineRange.startLine,
          endLine: lineRange.endLine,
          isEmpty: nextRange.startOffset === nextRange.endOffset,
        };
        this.currentRange = nextState;
        this.updateToolbarUI();

        const sel = update.state.selection.main;
        this.recordLocalCursorAnchors(nextRange.startOffset, sel.anchor, sel.head);
        this.publishAwareness(nextRange.startOffset, nextRange.endOffset, sel.anchor, sel.head);
        this.onRangeChange(nextState);
      }
      this.onDocEdit?.();
      this.onCursorChange?.(this.getCursorSnapshot());
      return;
    }

    if (update.selectionSet) {
      const sel = update.state.selection.main;
      this.recordLocalCursorAnchors(range.startOffset, sel.anchor, sel.head);
      this.publishAwareness(range.startOffset, range.endOffset, sel.anchor, sel.head);
      this.onCursorChange?.(this.getCursorSnapshot());
    }
  }

  private handleYTextChange = (_event: Y.YTextEvent, tr: Y.Transaction): void => {
    if (this.destroyed) return;
    if (tr.origin === LOCAL_EDIT_ORIGIN) return;

    const nextRange = resolveSliceAnchors(this.doc, this.yText, this.anchors);
    if (!nextRange) {
      this.onClose();
      return;
    }

    const fullText = this.yText.toString();
    const nextSlice = fullText.slice(nextRange.startOffset, nextRange.endOffset);
    const lineRange = offsetsToLineRange(fullText, nextRange.startOffset, nextRange.endOffset);
    const nextState = {
      startLine: lineRange.startLine,
      endLine: lineRange.endLine,
      isEmpty: nextRange.startOffset === nextRange.endOffset,
    };

    const rangeChanged =
      nextState.startLine !== this.currentRange.startLine ||
      nextState.endLine !== this.currentRange.endLine ||
      nextState.isEmpty !== this.currentRange.isEmpty;

    this.currentRange = nextState;
    this.updateToolbarUI();

    const curSlice = this.view.state.doc.toString();
    const change = minimalStringChange(curSlice, nextSlice);
    if (change) {
      // Restore cursor using Yjs RelativePosition anchors so concurrent edits never jump the caret
      let anchor = this.view.state.selection.main.anchor;
      let head = this.view.state.selection.main.head;
      if (this.lastAnchorRel && this.lastHeadRel) {
        const absA = Y.createAbsolutePositionFromRelativePosition(this.lastAnchorRel, this.doc);
        const absH = Y.createAbsolutePositionFromRelativePosition(this.lastHeadRel, this.doc);
        if (absA && absH && absA.type === this.yText && absH.type === this.yText) {
          anchor = Math.max(0, Math.min(nextSlice.length, absA.index - nextRange.startOffset));
          head = Math.max(0, Math.min(nextSlice.length, absH.index - nextRange.startOffset));
        }
      }
      anchor = Math.max(0, Math.min(nextSlice.length, anchor));
      head = Math.max(0, Math.min(nextSlice.length, head));

      this.view.dispatch({
        changes: change,
        selection: EditorSelection.range(anchor, head),
        annotations: EXTERNAL_SYNC_ANNOTATION.of(true),
      });
      this.recordLocalCursorAnchors(nextRange.startOffset, anchor, head);
    }

    if (rangeChanged) {
      this.onRangeChange(nextState);
    }
    this.refreshRemoteCursors();
    this.onCursorChange?.(this.getCursorSnapshot());
  };

  private handleAwarenessChange = (): void => {
    if (this.destroyed) return;
    this.refreshRemoteCursors();
  };

  private refreshRemoteCursors(): void {
    const range = resolveSliceAnchors(this.doc, this.yText, this.anchors);
    if (!range) return;

    const cursors: RemoteCursorInfo[] = [];
    const localId = this.awareness.clientID;

    for (const [clientId, rawState] of this.awareness.getStates().entries()) {
      if (clientId === localId) continue;
      const st = rawState as ProzenAwarenessState | undefined;
      const editing = st?.editing;
      if (!editing || editing.file !== this.file) continue;

      const headRel = arrayToRelPos(editing.headRel);
      const anchorRel = arrayToRelPos(editing.anchorRel) ?? headRel;
      if (!headRel || !anchorRel) continue;

      const absHead = Y.createAbsolutePositionFromRelativePosition(headRel, this.doc);
      const absAnchor = Y.createAbsolutePositionFromRelativePosition(anchorRel, this.doc);
      if (!absHead || !absAnchor || absHead.type !== this.yText || absAnchor.type !== this.yText) {
        continue;
      }

      // Only show carets falling inside our active slice
      if (absHead.index < range.startOffset || absHead.index > range.endOffset) {
        continue;
      }

      const sliceLen = range.endOffset - range.startOffset;
      cursors.push({
        name: st?.user?.name || "Collaborator",
        color: st?.user?.color || "#8b5cf6",
        anchor: Math.max(0, Math.min(sliceLen, absAnchor.index - range.startOffset)),
        head: Math.max(0, Math.min(sliceLen, absHead.index - range.startOffset)),
      });
    }

    this.view.dispatch({
      effects: setRemoteCursorsEffect.of(cursors),
    });
  }
}
