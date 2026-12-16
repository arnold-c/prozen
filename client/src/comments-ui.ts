import {
  type CommentPermissionLevel,
  type ProzenCommentAnchor,
  type ProzenUserIdentity,
  type SessionCapabilities,
  MARKERS,
  Y,
  addAnchoredComment,
  deleteAnchoredComment,
  effectiveCommentLevel,
  getCommentsArray,
  getFilesMap,
  listAnchoredComments,
  replyToAnchoredComment,
  resolveCommentRange,
  setCommentResolved,
} from "@prozen/shared";

export interface CommentTargetDraft {
  file: string;
  startOffset: number;
  endOffset: number;
  exactQuote: string;
  line: number;
}

export interface CommentsPanelOptions {
  doc: Y.Doc;
  canComment: boolean;
  /** Granular comment permission level (defaults to `"moderate"` when `canComment` is true, else `"none"`). */
  commentLevel?: CommentPermissionLevel;
  getUser: () => ProzenUserIdentity;
  getUserIdentity?: () => { name: string; color?: string; email?: string; verified: boolean };
  onUpdateDisplayName?: (name: string) => void;
  onOpen?: () => void;
  onJumpToFileLine: (file: string, line: number) => void;
  onCountChange?: (openCount: number, totalCount: number) => void;
  /** Optional provider returning the set of `.qmd` files rendered on the currently viewed page (for multi-page books/websites). */
  getActivePageFiles?: () => Set<string> | null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 15) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

/**
 * Convert a 1-based line number range in a file string into character offsets `[startOffset, endOffset]`.
 */
export function lineRangeToOffsets(
  fileText: string,
  startLine: number,
  endLine: number,
): { startOffset: number; endOffset: number } {
  const lines = fileText.split("\n");
  const clampedStart = Math.max(1, Math.min(lines.length, startLine));
  const clampedEnd = Math.max(clampedStart, Math.min(lines.length, endLine));

  let startOffset = 0;
  for (let i = 0; i < clampedStart - 1; i++) {
    startOffset += lines[i]!.length + 1;
  }
  let endOffset = startOffset;
  for (let i = clampedStart - 1; i < clampedEnd; i++) {
    endOffset += lines[i]!.length + (i < clampedEnd - 1 ? 1 : 0);
  }
  return { startOffset, endOffset };
}

/**
 * Convert a character offset in a file string back into a 1-based line number.
 */
export function offsetToLine(fileText: string, offset: number): number {
  const clamped = Math.max(0, Math.min(fileText.length, offset));
  let line = 1;
  for (let i = 0; i < clamped; i++) {
    if (fileText.charCodeAt(i) === 10) line++;
  }
  return line;
}

const COMMENT_BUBBLE_ICON_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <path d="M2.5 3.75C2.5 2.78 3.28 2 4.25 2h7.5C12.72 2 13.5 2.78 13.5 3.75v5.5c0 .97-.78 1.75-1.75 1.75H6.6l-2.85 2.35c-.32.26-.8.03-.8-.38V11H4.25C3.28 11 2.5 10.22 2.5 9.25v-5.5Z" fill="currentColor"/>
</svg>`;

/**
 * Locate the exact DOM `Range` corresponding to `exactQuote` inside `rootEl`, normalizing
 * whitespace across inline formatting elements (e.g., `<em>`, `<strong>`, `<a>`, `<code>`).
 * Returns `null` if the quote no longer matches verbatim in the rendered block.
 */
export function findQuoteRangeInElement(rootEl: HTMLElement, exactQuote: string): Range | null {
  const rawNeedle = exactQuote.trim();
  if (!rawNeedle) return null;

  const doc = rootEl.ownerDocument;
  if (!doc || typeof doc.createTreeWalker !== "function" || typeof doc.createRange !== "function") {
    return null;
  }

  // Collect visible text nodes, skipping Prozen chrome/editor overlays inside the block
  const chars: string[] = [];
  const refs: Array<{ node: Text; offset: number }> = [];
  let prevWasSpace = true;

  const walker = doc.createTreeWalker(rootEl, 4 /* NodeFilter.SHOW_TEXT */);
  let cur = walker.nextNode() as Text | null;
  while (cur) {
    const parentEl = cur.parentElement;
    if (
      parentEl &&
      !parentEl.closest(
        `.prozen-peer-badge, .prozen-editor-slot, .prozen-preview-cursor, .prozen-comment-bubble, .prozen-comment-popover`,
      )
    ) {
      const value = cur.nodeValue ?? "";
      for (let i = 0; i < value.length; i++) {
        const ch = value[i]!;
        if (/\s/.test(ch)) {
          if (!prevWasSpace) {
            chars.push(" ");
            refs.push({ node: cur, offset: i });
            prevWasSpace = true;
          }
        } else {
          chars.push(ch);
          refs.push({ node: cur, offset: i });
          prevWasSpace = false;
        }
      }
    }
    cur = walker.nextNode() as Text | null;
  }

  // Trim trailing synthetic space
  while (chars.length > 0 && chars[chars.length - 1] === " ") {
    chars.pop();
    refs.pop();
  }
  if (chars.length === 0) return null;

  const haystack = chars.join("");
  const candidates = [
    rawNeedle.replace(/\s+/g, " "),
    rawNeedle.replace(/[*_`~]+/g, "").replace(/\s+/g, " ").trim(),
  ].filter((s, idx, arr) => s.length >= 2 && arr.indexOf(s) === idx);

  for (const needle of candidates) {
    let idx = haystack.indexOf(needle);
    if (idx === -1) {
      idx = haystack.toLowerCase().indexOf(needle.toLowerCase());
    }
    if (idx !== -1) {
      const endIdx = idx + needle.length - 1;
      const startRef = refs[idx];
      const endRef = refs[endIdx];
      if (!startRef || !endRef) continue;
      try {
        const range = doc.createRange();
        range.setStart(startRef.node, startRef.offset);
        range.setEnd(endRef.node, endRef.offset + 1);
        return range;
      } catch {
        return null;
      }
    }
  }

  return null;
}

/**
 * Real-time CRDT-backed Anchored Comments drawer + selection quick-comment button.
 * Works identically in local mode and on remote relay sessions for `host`, `editor`,
 * and `commenter` roles (and read-only for `viewer`).
 */
export class ProzenCommentsPanel {
  private readonly doc: Y.Doc;
  private canComment: boolean;
  private commentLevel: CommentPermissionLevel;
  private readonly getUser: () => ProzenUserIdentity;
  private readonly getUserIdentity?: () => { name: string; color?: string; email?: string; verified: boolean };
  private readonly onUpdateDisplayName?: (name: string) => void;
  private readonly onOpen?: () => void;
  private readonly onJumpToFileLine: (file: string, line: number) => void;
  private readonly onCountChange?: (openCount: number, totalCount: number) => void;
  private readonly getActivePageFiles?: () => Set<string> | null;
  private multiPage = false;
  private pageScope: "page" | "all" = "page";
  private pageScopeRowEl!: HTMLDivElement;

  public readonly drawerEl: HTMLDivElement;
  public readonly selectionBtnEl: HTMLButtonElement;
  public readonly inlineComposerEl: HTMLFormElement;
  public readonly markersLayerEl: HTMLDivElement;
  public readonly highlightLayerEl: HTMLDivElement;
  public readonly popoverEl: HTMLDivElement;

  private identityRowEl!: HTMLDivElement;
  private composerEl!: HTMLFormElement;
  private composerQuoteEl!: HTMLDivElement;
  private composerTextareaEl!: HTMLTextAreaElement;
  private inlineComposerQuoteEl!: HTMLDivElement;
  private inlineComposerTextareaEl!: HTMLTextAreaElement;
  private listEl!: HTMLDivElement;
  private filter: "open" | "resolved" | "all" = "open";
  private openState = false;
  private focusedCommentId: string | null = null;
  private pendingTarget: CommentTargetDraft | null = null;
  private pendingSelectionRect: { top: number; left: number; bottom: number; right: number } | null =
    null;
  private activeHoverAnchorEl: HTMLElement | null = null;
  private activeHoverBubbleEl: HTMLButtonElement | null = null;
  private activeHoverCommentIds: string[] = [];
  private pointerOverBubbleOrPopover = false;
  private hidePopoverTimer: ReturnType<typeof setTimeout> | null = null;
  private resizeRaf: number | null = null;
  private readonly onCommentsDeep: () => void;
  private readonly onSelectionUp: (ev: MouseEvent) => void;
  private handledMouseUpEvent: Event | null = null;
  private readonly onWindowResize: () => void;
  private readonly onDocumentKeyDown: (ev: KeyboardEvent) => void;
  private readonly onDocumentClickOutsidePopover: (ev: MouseEvent) => void;

  constructor(options: CommentsPanelOptions) {
    this.doc = options.doc;
    this.commentLevel =
      options.commentLevel ?? (options.canComment ? "moderate" : "none");
    this.canComment = options.canComment && this.commentLevel !== "none";
    this.getUser = options.getUser;
    this.getUserIdentity = options.getUserIdentity;
    this.onUpdateDisplayName = options.onUpdateDisplayName;
    this.onOpen = options.onOpen;
    this.onJumpToFileLine = options.onJumpToFileLine;
    this.onCountChange = options.onCountChange;
    this.getActivePageFiles = options.getActivePageFiles;

    this.drawerEl = this.createDrawer();
    this.selectionBtnEl = this.createSelectionButton();
    this.inlineComposerEl = this.createInlineComposer();
    this.highlightLayerEl = this.createHighlightLayer();
    this.markersLayerEl = this.createMarkersLayer();
    this.popoverEl = this.createCommentPopover();

    document.body.appendChild(this.highlightLayerEl);
    document.body.appendChild(this.markersLayerEl);
    document.body.appendChild(this.popoverEl);
    document.body.appendChild(this.inlineComposerEl);
    document.body.appendChild(this.drawerEl);
    document.body.appendChild(this.selectionBtnEl);

    this.onCommentsDeep = () => {
      this.renderComments();
    };
    getCommentsArray(this.doc).observeDeep(this.onCommentsDeep);

    this.onSelectionUp = (ev: MouseEvent) => {
      if (this.handledMouseUpEvent === ev) {
        this.handledMouseUpEvent = null;
        return;
      }
      this.checkTextSelectionForComment();
    };
    document.addEventListener("mouseup", this.onSelectionUp);

    this.onWindowResize = () => {
      if (this.resizeRaf !== null) cancelAnimationFrame(this.resizeRaf);
      this.resizeRaf = requestAnimationFrame(() => {
        this.resizeRaf = null;
        this.refreshMarkers();
      });
    };
    window.addEventListener("resize", this.onWindowResize, { passive: true });

    this.onDocumentKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        if (this.inlineComposerEl.style.display !== "none") {
          this.clearDraft();
        }
        if (this.popoverEl.style.display !== "none") {
          this.hideCommentPopoverNow();
        }
      }
    };
    document.addEventListener("keydown", this.onDocumentKeyDown);

    this.onDocumentClickOutsidePopover = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (
        this.inlineComposerEl.style.display !== "none" &&
        target &&
        !this.inlineComposerEl.contains(target) &&
        !this.selectionBtnEl.contains(target)
      ) {
        this.clearDraft();
      }
      if (this.popoverEl.style.display === "none") return;
      if (
        target &&
        !this.popoverEl.contains(target) &&
        !this.markersLayerEl.contains(target)
      ) {
        this.hideCommentPopoverNow();
      }
    };
    document.addEventListener("click", this.onDocumentClickOutsidePopover);

    this.syncIdentityUI();
    this.updateCommentHint();
    this.renderComments();
  }

  private createDrawer(): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "prozen-drawer prozen-comments-drawer";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Anchored Comments");
    el.innerHTML = `
      <div class="prozen-drawer-header">
        <div class="prozen-drawer-title">Comments</div>
        <button type="button" class="prozen-drawer-icon-btn prozen-comments-close-btn" title="Close">×</button>
      </div>
      <div class="prozen-comments-identity-row" style="display:none"></div>
      <div class="prozen-comments-tabs">
        <button type="button" class="prozen-tab-btn active" data-filter="open">Open</button>
        <button type="button" class="prozen-tab-btn" data-filter="resolved">Resolved</button>
        <button type="button" class="prozen-tab-btn" data-filter="all">All</button>
      </div>
      <div class="prozen-comments-scope-tabs" style="display:none">
        <button type="button" class="prozen-scope-btn active" data-scope="page">This page</button>
        <button type="button" class="prozen-scope-btn" data-scope="all">All pages</button>
      </div>
      <form class="prozen-comment-composer" style="display:none">
        <div class="prozen-composer-quote"></div>
        <textarea class="prozen-composer-input" rows="3" placeholder="Add a comment on this passage…"></textarea>
        <div class="prozen-composer-actions">
          <button type="button" class="prozen-secondary-btn prozen-composer-cancel">Cancel</button>
          <button type="submit" class="prozen-primary-btn">Post comment</button>
        </div>
      </form>
      <div class="prozen-comments-hint">
        Select prose text in the document to anchor a new comment.
      </div>
      <div class="prozen-comments-list"></div>
    `;

    this.identityRowEl = el.querySelector<HTMLDivElement>(".prozen-comments-identity-row")!;
    this.pageScopeRowEl = el.querySelector<HTMLDivElement>(".prozen-comments-scope-tabs")!;
    this.composerEl = el.querySelector<HTMLFormElement>(".prozen-comment-composer")!;
    this.composerQuoteEl = el.querySelector<HTMLDivElement>(".prozen-composer-quote")!;
    this.composerTextareaEl = el.querySelector<HTMLTextAreaElement>(".prozen-composer-input")!;
    this.listEl = el.querySelector<HTMLDivElement>(".prozen-comments-list")!;

    el.addEventListener("click", (ev) => ev.stopPropagation());

    el.querySelector(".prozen-comments-close-btn")!.addEventListener("click", () => this.close());

    el.querySelectorAll<HTMLButtonElement>(".prozen-tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.filter as "open" | "resolved" | "all";
        this.filter = next;
        el.querySelectorAll(".prozen-tab-btn").forEach((b) =>
          b.classList.toggle("active", b === btn),
        );
        this.renderComments();
      });
    });

    el.querySelectorAll<HTMLButtonElement>(".prozen-scope-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.scope as "page" | "all";
        this.pageScope = next;
        el.querySelectorAll(".prozen-scope-btn").forEach((b) =>
          b.classList.toggle("active", b === btn),
        );
        this.renderComments();
      });
    });

    el.querySelector(".prozen-composer-cancel")!.addEventListener("click", () => {
      this.clearDraft();
    });

    this.composerEl.addEventListener("submit", (ev) => {
      ev.preventDefault();
      this.submitDraft(this.composerTextareaEl);
    });

    this.composerTextareaEl.addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        this.submitDraft(this.composerTextareaEl);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        this.clearDraft();
      }
    });

    return el;
  }

  private createInlineComposer(): HTMLFormElement {
    const form = document.createElement("form");
    form.className = "prozen-inline-composer";
    form.setAttribute("role", "dialog");
    form.setAttribute("aria-label", "New anchored comment");
    form.style.display = "none";
    form.innerHTML = `
      <div class="prozen-composer-quote prozen-inline-composer-quote"></div>
      <textarea class="prozen-composer-input prozen-inline-composer-input" rows="3" placeholder="Add a comment… (⌘/Ctrl+Enter to post)"></textarea>
      <div class="prozen-composer-actions">
        <span class="prozen-composer-shortcut">⌘/Ctrl+Enter</span>
        <button type="button" class="prozen-secondary-btn prozen-inline-composer-cancel">Cancel</button>
        <button type="submit" class="prozen-primary-btn">Post</button>
      </div>
    `;

    this.inlineComposerQuoteEl = form.querySelector<HTMLDivElement>(".prozen-inline-composer-quote")!;
    this.inlineComposerTextareaEl = form.querySelector<HTMLTextAreaElement>(
      ".prozen-inline-composer-input",
    )!;

    form.addEventListener("click", (ev) => ev.stopPropagation());
    form.querySelector(".prozen-inline-composer-cancel")!.addEventListener("click", () => {
      this.clearDraft();
    });
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      this.submitDraft(this.inlineComposerTextareaEl);
    });
    this.inlineComposerTextareaEl.addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        this.submitDraft(this.inlineComposerTextareaEl);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        this.clearDraft();
      }
    });

    return form;
  }

  private createSelectionButton(): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "prozen-selection-comment-btn";
    btn.textContent = "+ Comment";
    btn.style.display = "none";
    btn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    btn.addEventListener("mouseup", (ev) => {
      ev.stopPropagation();
    });
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const draft = this.pendingTarget;
      const anchorRect = this.pendingSelectionRect;
      this.hideSelectionButton();
      if (draft) {
        this.startCommentDraft(draft, { anchorRect: anchorRect ?? undefined });
      }
    });
    return btn;
  }

  private createHighlightLayer(): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "prozen-comment-highlight-layer";
    el.setAttribute("aria-hidden", "true");
    return el;
  }

  private createMarkersLayer(): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "prozen-comment-markers-layer";
    el.setAttribute("aria-label", "Document comment indicators");
    return el;
  }

  private createCommentPopover(): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "prozen-comment-popover";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Comment thread preview");
    el.style.display = "none";

    el.addEventListener("click", (ev) => ev.stopPropagation());
    el.addEventListener("mouseenter", () => {
      this.pointerOverBubbleOrPopover = true;
      this.cancelHidePopoverTimer();
    });
    el.addEventListener("mouseleave", () => {
      this.pointerOverBubbleOrPopover = false;
      this.scheduleHidePopover();
    });
    el.addEventListener("focusin", () => {
      this.cancelHidePopoverTimer();
    });
    el.addEventListener("focusout", () => {
      setTimeout(() => {
        if (!this.pointerOverBubbleOrPopover && !this.popoverEl.contains(document.activeElement)) {
          this.scheduleHidePopover();
        }
      }, 0);
    });
    return el;
  }

  public syncIdentityUI(): void {
    const id = this.getUserIdentity?.();
    if (!id) {
      this.identityRowEl.style.display = "none";
      return;
    }
    this.identityRowEl.style.display = "";
    const dot = id.color
      ? `<span class="prozen-author-dot" style="background:${escapeHtml(id.color)}"></span>`
      : "";
    const modeKey = id.verified && id.email ? `v:${id.email}` : "anon";
    let input = this.identityRowEl.querySelector<HTMLInputElement>(".prozen-comments-name-input");
    if (!input || this.identityRowEl.dataset.identityKey !== modeKey) {
      this.identityRowEl.dataset.identityKey = modeKey;
      this.identityRowEl.innerHTML = `
        ${
          id.verified && id.email
            ? `<div class="prozen-comments-verified-email">${dot}<span>${escapeHtml(id.email)}</span></div>`
            : ""
        }
        <div class="prozen-comments-name-field">
          <label class="prozen-drawer-field-label" for="prozen-comments-name-input">${
            id.verified && id.email ? "Display name" : `${dot} Your name`
          }</label>
          <input id="prozen-comments-name-input" class="prozen-checkpoint-input prozen-comments-name-input" type="text" maxlength="48" placeholder="Set display name…" />
        </div>
      `;
      input = this.identityRowEl.querySelector<HTMLInputElement>(".prozen-comments-name-input")!;
      input.addEventListener("input", () => {
        this.onUpdateDisplayName?.(input!.value);
      });
    }
    if (document.activeElement !== input) {
      input.value = id.name === "You" ? "" : id.name;
    }
  }

  public isOpen(): boolean {
    return this.openState;
  }

  public open(): void {
    this.openState = true;
    this.onOpen?.();
    this.drawerEl.classList.add("open");
    this.syncIdentityUI();
    this.updateCommentHint();
    this.renderComments();
  }

  public focusComment(commentId: string): void {
    const all = listAnchoredComments(this.doc);
    const target = all.find((c) => c.id === commentId);
    if (!target) {
      this.open();
      return;
    }

    const desiredFilter: "open" | "resolved" = target.resolved ? "resolved" : "open";
    if (this.filter !== "all" && this.filter !== desiredFilter) {
      this.filter = desiredFilter;
      this.drawerEl.querySelectorAll<HTMLButtonElement>(".prozen-tab-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.filter === this.filter);
      });
    }

    this.focusedCommentId = commentId;
    this.hideCommentPopoverNow();
    this.open();

    const card = this.listEl.querySelector<HTMLElement>(
      `.prozen-comment-card[data-comment-id="${CSS?.escape ? CSS.escape(commentId) : commentId}"]`,
    );
    if (card) {
      card.scrollIntoView?.({ behavior: "smooth", block: "center" });
      const replyInput = card.querySelector<HTMLInputElement>(".prozen-reply-input");
      replyInput?.focus();
    }
  }

  public close(): void {
    this.openState = false;
    this.drawerEl.classList.remove("open");
  }

  public toggle(): void {
    if (this.openState) this.close();
    else this.open();
  }

  private isOwnComment(c: ProzenCommentAnchor): boolean {
    const me = this.getUser();
    if (me.email) {
      return Boolean(
        c.author.email && c.author.email.trim().toLowerCase() === me.email.trim().toLowerCase(),
      );
    }
    return !c.author.email;
  }

  private canResolveComment(c: ProzenCommentAnchor): boolean {
    if (!this.canComment || this.commentLevel === "none") return false;
    if (this.commentLevel === "moderate" || this.commentLevel === "resolve") return true;
    return this.isOwnComment(c);
  }

  private canDeleteComment(c: ProzenCommentAnchor): boolean {
    if (!this.canComment || this.commentLevel === "none") return false;
    if (this.commentLevel === "moderate") return true;
    return this.isOwnComment(c);
  }

  private updateCommentHint(): void {
    const hint = this.drawerEl.querySelector<HTMLElement>(".prozen-comments-hint");
    if (!hint) return;
    if (!this.canComment || this.commentLevel === "none") {
      hint.textContent = "Read-only view of anchored comments.";
    } else if (this.commentLevel === "own") {
      hint.textContent =
        "Select prose text to comment. You can reply to any thread and resolve or delete your own comments.";
    } else if (this.commentLevel === "resolve") {
      hint.textContent =
        "Select prose text to comment. You can reply to and resolve any thread, and delete your own comments.";
    } else {
      hint.textContent = "Select prose text in the document to anchor a new comment.";
    }
  }

  public setCommentPermissions(opts: {
    canComment: boolean;
    commentLevel?: CommentPermissionLevel;
  }): void {
    const level: CommentPermissionLevel = opts.canComment
      ? (opts.commentLevel ?? "moderate")
      : "none";
    this.commentLevel = level;
    this.canComment = opts.canComment && level !== "none";
    if (!this.canComment) {
      this.hideSelectionButton();
      this.clearDraft();
    }
    this.updateCommentHint();
    this.renderComments();
  }

  public setCapabilities(capabilities: SessionCapabilities): void {
    const level = effectiveCommentLevel(capabilities);
    this.setCommentPermissions({
      canComment: capabilities.canComment && level !== "none",
      commentLevel: level,
    });
  }

  public setCanComment(canComment: boolean): void {
    this.setCommentPermissions({
      canComment,
      commentLevel: canComment ? (this.commentLevel === "none" ? "moderate" : this.commentLevel) : "none",
    });
  }

  public startCommentOnBlock(file: string, startLine: number, endLine: number, quoteHint?: string): void {
    if (!this.canComment) return;
    const yText = getFilesMap(this.doc).get(file);
    if (!yText) return;
    const fullText = yText.toString();
    const { startOffset, endOffset } = lineRangeToOffsets(fullText, startLine, endLine);
    const rawSlice = fullText.slice(startOffset, endOffset).trim();
    const exactQuote = (quoteHint?.trim() || rawSlice).replace(/\s+/g, " ").slice(0, 140);
    this.startCommentDraft({
      file,
      startOffset,
      endOffset: Math.max(startOffset, endOffset),
      exactQuote: exactQuote || `${file}:${startLine}`,
      line: startLine,
    });
  }

  public startCommentDraft(
    draft: CommentTargetDraft,
    options: { anchorRect?: { top: number; left: number; bottom: number; right: number } } = {},
  ): void {
    if (!this.canComment) return;
    this.pendingTarget = draft;
    const quoteText = `[${draft.file}:${draft.line}] "${draft.exactQuote}"`;
    // Keep drawer composer populated for drawer/programmatic workflows without forcing the sidebar open
    this.composerQuoteEl.textContent = quoteText;
    this.composerEl.style.display = "";

    // Open lightweight floating inline composer near the selection without opening the comments sidebar
    this.hideCommentPopoverNow();
    this.inlineComposerQuoteEl.textContent = quoteText;
    this.inlineComposerTextareaEl.value = "";
    this.inlineComposerEl.style.display = "";

    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const popW = 320;
    const popH = 180;
    let rect = options.anchorRect;
    if (!rect) {
      const anchorEl = this.findAnchorElementForComment(draft.file, draft.line, draft.line + 1);
      if (anchorEl) {
        const b = anchorEl.getBoundingClientRect();
        rect = { top: b.top, left: b.left, bottom: b.bottom, right: b.right };
      }
    }
    const left = rect
      ? Math.max(12, Math.min(vw - popW - 12, rect.left))
      : Math.max(12, Math.round((vw - popW) / 2));
    const preferredTop = rect ? rect.bottom + 8 : 80;
    const top =
      preferredTop + popH > vh - 12 && rect
        ? Math.max(12, rect.top - popH - 8)
        : Math.max(12, Math.min(vh - popH - 12, preferredTop));

    this.inlineComposerEl.style.left = `${Math.round(left)}px`;
    this.inlineComposerEl.style.top = `${Math.round(top)}px`;
    this.inlineComposerTextareaEl.focus();
  }

  private clearDraft(): void {
    this.pendingTarget = null;
    this.pendingSelectionRect = null;
    this.composerTextareaEl.value = "";
    this.composerEl.style.display = "none";
    this.inlineComposerTextareaEl.value = "";
    this.inlineComposerEl.style.display = "none";
  }

  private submitDraft(sourceInput?: HTMLTextAreaElement): void {
    if (!this.canComment || !this.pendingTarget) return;
    const body = (sourceInput ?? this.composerTextareaEl).value.trim();
    if (!body) return;
    addAnchoredComment(this.doc, {
      file: this.pendingTarget.file,
      startOffset: this.pendingTarget.startOffset,
      endOffset: this.pendingTarget.endOffset,
      exactQuote: this.pendingTarget.exactQuote,
      body,
      author: this.getUser(),
    });
    this.clearDraft();
    this.renderComments();
  }

  public hideSelectionButton(): void {
    this.selectionBtnEl.style.display = "none";
  }

  public captureSelectionForComment(ev?: Event): void {
    this.handledMouseUpEvent = ev ?? null;
    this.checkTextSelectionForComment();
  }

  private checkTextSelectionForComment(): void {
    if (!this.canComment) {
      this.hideSelectionButton();
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      this.hideSelectionButton();
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 2) {
      this.hideSelectionButton();
      return;
    }

    const range = sel.getRangeAt(0);
    const container =
      range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
        ? (range.commonAncestorContainer as Element)
        : range.commonAncestorContainer.parentElement;
    if (!container) {
      this.hideSelectionButton();
      return;
    }
    if (
      container.closest(
        `.prozen-drawer, .prozen-pill, .prozen-config-popover, .prozen-comment-popover, .prozen-inline-composer, .prozen-comment-markers-layer, #${MARKERS.editorSlotId}`,
      )
    ) {
      this.hideSelectionButton();
      return;
    }

    const editable = container.closest<HTMLElement>(`[${MARKERS.editableAttr}="true"]`);
    if (!editable) {
      this.hideSelectionButton();
      return;
    }
    const file = editable.getAttribute(MARKERS.fileAttr);
    const startLine = Number(editable.getAttribute(MARKERS.lineAttr));
    const endLine = Number(editable.getAttribute(MARKERS.lineEndAttr));
    if (!file || !Number.isFinite(startLine) || !Number.isFinite(endLine)) {
      this.hideSelectionButton();
      return;
    }

    const yText = getFilesMap(this.doc).get(file);
    if (!yText) {
      this.hideSelectionButton();
      return;
    }
    const fullText = yText.toString();
    const blockOffsets = lineRangeToOffsets(fullText, startLine, endLine);
    const blockSlice = fullText.slice(blockOffsets.startOffset, blockOffsets.endOffset);
    const exactMatchIdx = blockSlice.indexOf(text);
    const startOffset =
      exactMatchIdx !== -1 ? blockOffsets.startOffset + exactMatchIdx : blockOffsets.startOffset;
    const endOffset =
      exactMatchIdx !== -1 ? startOffset + text.length : blockOffsets.endOffset;

    this.pendingTarget = {
      file,
      startOffset,
      endOffset,
      exactQuote: text.replace(/\s+/g, " ").slice(0, 140),
      line: offsetToLine(fullText, startOffset),
    };

    const rect = range.getBoundingClientRect();
    this.pendingSelectionRect = {
      top: rect.top,
      left: rect.left,
      bottom: rect.bottom,
      right: rect.right,
    };
    this.selectionBtnEl.style.display = "";
    this.selectionBtnEl.style.top = `${Math.max(8, rect.top - 34)}px`;
    this.selectionBtnEl.style.left = `${Math.max(8, Math.min(window.innerWidth - 110, rect.left))}px`;
  }

  public setMultiPage(enabled: boolean): void {
    this.multiPage = enabled;
    if (this.pageScopeRowEl) {
      this.pageScopeRowEl.style.display = enabled ? "" : "none";
    }
    this.renderComments();
  }

  public renderComments(): void {
    const all = listAnchoredComments(this.doc);
    const activeFiles = this.multiPage ? (this.getActivePageFiles?.() ?? null) : null;
    const scoped =
      this.multiPage && this.pageScope === "page" && activeFiles
        ? all.filter((c) => activeFiles.has(c.file))
        : all;

    const openCount = all.filter((c) => !c.resolved).length;
    this.onCountChange?.(openCount, all.length);

    const visible = scoped.filter((c) => {
      if (this.filter === "open") return !c.resolved;
      if (this.filter === "resolved") return c.resolved;
      return true;
    });

    this.listEl.innerHTML = "";
    if (visible.length === 0) {
      this.listEl.innerHTML = `<div class="prozen-drawer-empty">No ${
        this.filter === "all" ? "" : `${this.filter} `
      }comments yet.</div>`;
      this.refreshMarkers(all);
      return;
    }

    const filesMap = getFilesMap(this.doc);

    for (const c of visible) {
      const card = this.renderCommentCard(c, filesMap);
      if (this.focusedCommentId === c.id) {
        card.classList.add("focused");
      }
      this.listEl.appendChild(card);
    }

    this.refreshMarkers(all);
  }

  private findAnchorElementForComment(
    file: string,
    startLine: number,
    endLine: number,
  ): HTMLElement | null {
    const blocks = Array.from(
      document.querySelectorAll<HTMLElement>(`[${MARKERS.editableAttr}="true"]`),
    ).filter(
      (el) => el.getAttribute(MARKERS.fileAttr) === file && !el.closest(".prozen-cell-wrapper"),
    );
    if (blocks.length === 0) return null;

    let bestOverlap: HTMLElement | null = null;
    let bestOverlapDist = Infinity;
    let bestClosest: HTMLElement | null = null;
    let bestClosestDist = Infinity;

    for (const el of blocks) {
      const elStart = Number(el.getAttribute(MARKERS.lineAttr));
      const elEnd = Number(el.getAttribute(MARKERS.lineEndAttr));
      if (!Number.isFinite(elStart)) continue;
      const effectiveEnd = Number.isFinite(elEnd) && elEnd > elStart ? elEnd : elStart + 1;

      const overlaps = startLine < effectiveEnd && Math.max(startLine + 1, endLine) > elStart;
      const dist = Math.abs(elStart - startLine);
      if (overlaps && dist < bestOverlapDist) {
        bestOverlapDist = dist;
        bestOverlap = el;
      }
      if (dist < bestClosestDist) {
        bestClosestDist = dist;
        bestClosest = el;
      }
    }

    return bestOverlap ?? bestClosest;
  }

  public refreshMarkers(preloadedComments?: ProzenCommentAnchor[]): void {
    // Clear previous block indicators
    document.querySelectorAll<HTMLElement>("[data-prozen-has-comments]").forEach((el) => {
      el.removeAttribute("data-prozen-has-comments");
    });
    this.markersLayerEl.innerHTML = "";

    const all = preloadedComments ?? listAnchoredComments(this.doc);
    const openComments = all.filter((c) => !c.resolved);

    if (openComments.length === 0) {
      if (this.popoverEl.style.display !== "none") {
        this.hideCommentPopoverNow();
      }
      return;
    }

    // Group open comments by their resolved anchor DOM block
    const grouped = new Map<
      HTMLElement,
      Array<{ comment: ProzenCommentAnchor; startLine: number; endLine: number }>
    >();

    for (const c of openComments) {
      const resolved = resolveCommentRange(this.doc, c);
      const startLine = resolved ? resolved.lines.startLine : 1;
      const endLine = resolved ? resolved.lines.endLine : startLine + 1;
      const anchorEl = this.findAnchorElementForComment(c.file, startLine, endLine);
      if (!anchorEl) continue;

      const list = grouped.get(anchorEl) ?? [];
      list.push({ comment: c, startLine, endLine });
      grouped.set(anchorEl, list);
    }

    const scrollX = window.scrollX || 0;
    const scrollY = window.scrollY || 0;
    const docWidth = Math.max(
      document.documentElement?.clientWidth || 0,
      window.innerWidth || 0,
    );

    const entries = Array.from(grouped.entries()).map(([el, items]) => {
      const rect = el.getBoundingClientRect();
      return { el, items, rect };
    });
    entries.sort((a, b) => a.rect.top - b.rect.top);

    let lastPlacedBottom = -Infinity;
    let refreshedActiveAnchor: {
      el: HTMLElement;
      bubble: HTMLButtonElement;
      items: Array<{ comment: ProzenCommentAnchor; startLine: number; endLine: number }>;
    } | null = null;

    for (const { el, items, rect } of entries) {
      el.setAttribute("data-prozen-has-comments", String(items.length));

      const rawTop = Math.round(rect.top + scrollY + 2);
      const top = Math.max(rawTop, lastPlacedBottom + 6);
      lastPlacedBottom = top + 26;

      const desiredLeft = Math.round(rect.right + scrollX + 10);
      const maxLeft = docWidth > 60 ? docWidth + scrollX - 48 : desiredLeft;
      const left = Math.max(4, Math.min(desiredLeft, maxLeft));

      const bubble = document.createElement("button");
      bubble.type = "button";
      bubble.className = "prozen-comment-bubble";
      bubble.style.top = `${top}px`;
      bubble.style.left = `${left}px`;
      bubble.dataset.commentIds = items.map((it) => it.comment.id).join(",");
      bubble.dataset.primaryCommentId = items[0]!.comment.id;

      const accentColor = items[0]!.comment.author.color || "#d97706";
      bubble.style.setProperty("--prozen-comment-accent", accentColor);

      const countBadge =
        items.length > 1
          ? `<span class="prozen-comment-bubble-count">${items.length}</span>`
          : "";
      bubble.innerHTML = `${COMMENT_BUBBLE_ICON_SVG}${countBadge}`;
      bubble.title =
        items.length === 1
          ? `${items[0]!.comment.author.name}: ${items[0]!.comment.body.slice(0, 80)} (click to open in Comments)`
          : `${items.length} comments on this section (click to open in Comments)`;
      bubble.setAttribute(
        "aria-label",
        items.length === 1 ? "1 comment on this section" : `${items.length} comments on this section`,
      );

      bubble.addEventListener("mouseenter", () => {
        this.pointerOverBubbleOrPopover = true;
        this.cancelHidePopoverTimer();
        this.showCommentPopover(el, bubble, items);
      });
      bubble.addEventListener("mouseleave", () => {
        this.pointerOverBubbleOrPopover = false;
        this.scheduleHidePopover();
      });
      bubble.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this.focusComment(items[0]!.comment.id);
      });

      this.markersLayerEl.appendChild(bubble);

      // Keep active hover popover synchronized if its comments were updated (e.g. reply posted)
      if (
        this.popoverEl.style.display !== "none" &&
        (this.activeHoverAnchorEl === el ||
          items.some((it) => this.activeHoverCommentIds.includes(it.comment.id)))
      ) {
        refreshedActiveAnchor = { el, bubble, items };
      }
    }

    if (this.popoverEl.style.display !== "none") {
      if (refreshedActiveAnchor) {
        this.showCommentPopover(
          refreshedActiveAnchor.el,
          refreshedActiveAnchor.bubble,
          refreshedActiveAnchor.items,
        );
      } else {
        this.hideCommentPopoverNow();
      }
    }
  }

  private cancelHidePopoverTimer(): void {
    if (this.hidePopoverTimer !== null) {
      clearTimeout(this.hidePopoverTimer);
      this.hidePopoverTimer = null;
    }
  }

  private scheduleHidePopover(): void {
    this.cancelHidePopoverTimer();
    this.hidePopoverTimer = setTimeout(() => {
      this.hidePopoverTimer = null;
      if (
        this.pointerOverBubbleOrPopover ||
        this.popoverEl.contains(document.activeElement)
      ) {
        return;
      }
      this.hideCommentPopoverNow();
    }, 220);
  }

  private clearActiveHighlights(): void {
    this.highlightLayerEl.innerHTML = "";
    document
      .querySelectorAll<HTMLElement>(
        ".prozen-comment-block-hover, .prozen-comment-block-hover-exact, .prozen-comment-block-pinned",
      )
      .forEach((el) => {
        el.classList.remove(
          "prozen-comment-block-hover",
          "prozen-comment-block-hover-exact",
          "prozen-comment-block-pinned",
        );
      });
    this.markersLayerEl.querySelectorAll(".prozen-comment-bubble.active").forEach((el) => {
      el.classList.remove("active");
    });
  }

  private highlightCommentTarget(anchorEl: HTMLElement, comment: ProzenCommentAnchor): void {
    this.clearActiveHighlights();
    this.activeHoverBubbleEl?.classList.add("active");

    const resolved = resolveCommentRange(this.doc, comment);
    const collapsed = Boolean(resolved?.collapsed);
    let renderedRects = 0;

    if (!collapsed) {
      const range = findQuoteRangeInElement(anchorEl, comment.exactQuote);
      if (range && typeof range.getClientRects === "function") {
        const scrollX = window.scrollX || 0;
        const scrollY = window.scrollY || 0;
        const rects = Array.from(range.getClientRects());
        for (const r of rects) {
          if (r.width <= 0 || r.height <= 0) continue;
          const box = document.createElement("div");
          box.className = "prozen-comment-text-highlight";
          box.style.top = `${Math.round(r.top + scrollY)}px`;
          box.style.left = `${Math.round(r.left + scrollX)}px`;
          box.style.width = `${Math.round(r.width)}px`;
          box.style.height = `${Math.round(r.height)}px`;
          this.highlightLayerEl.appendChild(box);
          renderedRects++;
        }
      }
    }

    if (renderedRects > 0) {
      anchorEl.classList.add("prozen-comment-block-hover-exact");
    } else if (collapsed) {
      // Quoted text was deleted: anchor cleanly to a single location pin without highlighting newly typed text
      const rect = anchorEl.getBoundingClientRect();
      const scrollX = window.scrollX || 0;
      const scrollY = window.scrollY || 0;
      if (rect.height > 0) {
        const pin = document.createElement("div");
        pin.className = "prozen-comment-anchor-pin";
        pin.style.top = `${Math.round(rect.top + scrollY + 3)}px`;
        pin.style.left = `${Math.max(2, Math.round(rect.left + scrollX - 8))}px`;
        this.highlightLayerEl.appendChild(pin);
      }
      anchorEl.classList.add("prozen-comment-block-pinned");
    } else {
      anchorEl.classList.add("prozen-comment-block-hover");
    }
  }

  private showCommentPopover(
    anchorEl: HTMLElement,
    bubbleEl: HTMLButtonElement,
    items: Array<{ comment: ProzenCommentAnchor; startLine: number; endLine: number }>,
  ): void {
    this.activeHoverAnchorEl = anchorEl;
    this.activeHoverBubbleEl = bubbleEl;
    this.activeHoverCommentIds = items.map((it) => it.comment.id);

    // Preserve any in-progress reply text across live re-renders
    const draftReplies = new Map<string, string>();
    let focusedReplyCommentId: string | null = null;
    this.popoverEl
      .querySelectorAll<HTMLInputElement>(".prozen-popover-reply-input")
      .forEach((inp) => {
        const cid = inp.dataset.commentId;
        if (!cid) return;
        if (inp.value) draftReplies.set(cid, inp.value);
        if (document.activeElement === inp) focusedReplyCommentId = cid;
      });

    this.highlightCommentTarget(anchorEl, items[0]!.comment);

    this.popoverEl.innerHTML = "";
    for (const { comment: c } of items) {
      const itemEl = document.createElement("div");
      itemEl.className = "prozen-comment-popover-item";
      itemEl.dataset.commentId = c.id;

      const repliesHtml = (c.replies ?? [])
        .map(
          (r) => `
          <div class="prozen-comment-popover-reply">
            <div class="prozen-comment-author-row">
              <span class="prozen-author-dot" style="background:${escapeHtml(r.author.color)}"></span>
              <strong>${escapeHtml(r.author.name)}</strong>
              <span class="prozen-comment-time">${escapeHtml(formatTime(r.createdAt))}</span>
            </div>
            <div class="prozen-comment-body">${escapeHtml(r.body)}</div>
          </div>
        `,
        )
        .join("");

      const canResolveThis = this.canResolveComment(c);
      const canDeleteThis = this.canDeleteComment(c);
      const resolvedRange = resolveCommentRange(this.doc, c);
      const pinnedNote = resolvedRange?.collapsed
        ? `<div class="prozen-comment-pinned-note">Pinned near line ${resolvedRange.lines.startLine} (original text removed)</div>`
        : "";

      itemEl.innerHTML = `
        <div class="prozen-comment-author-row">
          <span class="prozen-author-dot" style="background:${escapeHtml(c.author.color)}"></span>
          <strong>${escapeHtml(c.author.name)}</strong>
          ${c.author.email ? `<span class="prozen-comment-email">${escapeHtml(c.author.email)}</span>` : ""}
          <span class="prozen-comment-time">${escapeHtml(formatTime(c.createdAt))}</span>
        </div>
        ${
          c.exactQuote
            ? `<div class="prozen-comment-popover-quote">“${escapeHtml(c.exactQuote)}”</div>`
            : ""
        }
        ${pinnedNote}
        <div class="prozen-comment-body">${escapeHtml(c.body)}</div>
        ${repliesHtml ? `<div class="prozen-comment-popover-replies">${repliesHtml}</div>` : ""}
        <div class="prozen-comment-popover-actions">
          ${
            canResolveThis
              ? `<button type="button" class="prozen-link-btn prozen-popover-resolve-btn">Resolve</button>`
              : ""
          }
          ${
            canDeleteThis
              ? `<button type="button" class="prozen-link-btn danger prozen-popover-delete-btn">Delete</button>`
              : ""
          }
          <button type="button" class="prozen-link-btn prozen-popover-open-btn">Open in panel →</button>
        </div>
        ${
          this.canComment
            ? `<form class="prozen-reply-form prozen-popover-reply-form">
                 <input type="text" class="prozen-reply-input prozen-popover-reply-input" data-comment-id="${escapeHtml(c.id)}" placeholder="Reply…" />
                 <button type="submit" class="prozen-secondary-btn">Reply</button>
               </form>`
            : ""
        }
      `;

      itemEl.addEventListener("mouseenter", () => {
        this.highlightCommentTarget(anchorEl, c);
      });

      itemEl.querySelector<HTMLButtonElement>(".prozen-popover-resolve-btn")?.addEventListener(
        "click",
        (ev) => {
          ev.stopPropagation();
          setCommentResolved(this.doc, c.id, true);
        },
      );

      itemEl.querySelector<HTMLButtonElement>(".prozen-popover-delete-btn")?.addEventListener(
        "click",
        (ev) => {
          ev.stopPropagation();
          deleteAnchoredComment(this.doc, c.id);
        },
      );

      itemEl.querySelector<HTMLButtonElement>(".prozen-popover-open-btn")?.addEventListener(
        "click",
        (ev) => {
          ev.stopPropagation();
          this.focusComment(c.id);
        },
      );

      const replyForm = itemEl.querySelector<HTMLFormElement>(".prozen-popover-reply-form");
      const replyInput = itemEl.querySelector<HTMLInputElement>(".prozen-popover-reply-input");
      if (replyInput && draftReplies.has(c.id)) {
        replyInput.value = draftReplies.get(c.id)!;
      }
      replyForm?.addEventListener("submit", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (!replyInput) return;
        const body = replyInput.value.trim();
        if (!body) return;
        replyInput.value = "";
        replyToAnchoredComment(this.doc, c.id, {
          body,
          author: this.getUser(),
        });
      });

      this.popoverEl.appendChild(itemEl);
    }

    this.popoverEl.style.display = "";

    // Position fixed relative to the bubble's viewport rect, clamped inside the viewport
    const bRect = bubbleEl.getBoundingClientRect();
    const pRect = this.popoverEl.getBoundingClientRect();
    const popW = pRect.width || 310;
    const popH = pRect.height || 180;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;

    // Prefer placing to the left of the right-margin bubble if there's room, else clamp cleanly
    let left = bRect.left - popW - 10;
    if (left < 12) {
      left = Math.min(vw - popW - 12, Math.max(12, bRect.right + 10));
    }
    const top = Math.max(12, Math.min(vh - popH - 12, bRect.top - 6));

    this.popoverEl.style.left = `${Math.round(left)}px`;
    this.popoverEl.style.top = `${Math.round(top)}px`;

    if (focusedReplyCommentId) {
      const restore = this.popoverEl.querySelector<HTMLInputElement>(
        `.prozen-popover-reply-input[data-comment-id="${CSS?.escape ? CSS.escape(focusedReplyCommentId) : focusedReplyCommentId}"]`,
      );
      restore?.focus();
    }
  }

  public hideCommentPopoverNow(): void {
    this.cancelHidePopoverTimer();
    this.popoverEl.style.display = "none";
    this.activeHoverAnchorEl = null;
    this.activeHoverBubbleEl = null;
    this.activeHoverCommentIds = [];
    this.clearActiveHighlights();
  }

  private renderCommentCard(
    c: ProzenCommentAnchor,
    filesMap: Y.Map<Y.Text>,
  ): HTMLDivElement {
    const card = document.createElement("div");
    card.className = `prozen-comment-card${c.resolved ? " resolved" : ""}`;
    card.dataset.commentId = c.id;

    const resolved = resolveCommentRange(this.doc, c);
    const liveLine = resolved ? resolved.lines.startLine : 1;

    const repliesHtml = (c.replies ?? [])
      .map(
        (r) => `
        <div class="prozen-comment-reply">
          <div class="prozen-comment-author-row">
            <span class="prozen-author-dot" style="background:${escapeHtml(r.author.color)}"></span>
            <strong>${escapeHtml(r.author.name)}</strong>
            <span class="prozen-comment-time">${escapeHtml(formatTime(r.createdAt))}</span>
          </div>
          <div class="prozen-comment-body">${escapeHtml(r.body)}</div>
        </div>
      `,
      )
      .join("");

    const canResolveThis = this.canResolveComment(c);
    const canDeleteThis = this.canDeleteComment(c);
    const actionButtonsHtml =
      canResolveThis || canDeleteThis
        ? `<div class="prozen-comment-actions">
             ${
               canResolveThis
                 ? `<button type="button" class="prozen-link-btn prozen-comment-resolve-btn">
                      ${c.resolved ? "Reopen" : "Resolve"}
                    </button>`
                 : ""
             }
             ${
               canDeleteThis
                 ? `<button type="button" class="prozen-link-btn danger prozen-comment-delete-btn">Delete</button>`
                 : ""
             }
           </div>`
        : "";

    card.innerHTML = `
      <div class="prozen-comment-author-row">
        <span class="prozen-author-dot" style="background:${escapeHtml(c.author.color)}"></span>
        <strong>${escapeHtml(c.author.name)}</strong>
        ${c.author.email ? `<span class="prozen-comment-email">${escapeHtml(c.author.email)}</span>` : ""}
        <span class="prozen-comment-time">${escapeHtml(formatTime(c.createdAt))}</span>
      </div>
      <button type="button" class="prozen-comment-quote-btn" title="Jump to passage in document">
        <span class="prozen-comment-loc">${escapeHtml(c.file)}:${liveLine}</span>
        “${escapeHtml(c.exactQuote)}”
      </button>
      <div class="prozen-comment-body">${escapeHtml(c.body)}</div>
      ${repliesHtml ? `<div class="prozen-comment-replies">${repliesHtml}</div>` : ""}
      ${actionButtonsHtml}
      ${
        this.canComment
          ? `<form class="prozen-reply-form">
               <input type="text" class="prozen-reply-input" placeholder="Reply…" />
               <button type="submit" class="prozen-secondary-btn">Reply</button>
             </form>`
          : ""
      }
    `;

    card.querySelector(".prozen-comment-quote-btn")!.addEventListener("click", () => {
      this.onJumpToFileLine(c.file, liveLine);
    });

    const resolveBtn = card.querySelector<HTMLButtonElement>(".prozen-comment-resolve-btn");
    resolveBtn?.addEventListener("click", () => {
      setCommentResolved(this.doc, c.id, !c.resolved);
    });

    const deleteBtn = card.querySelector<HTMLButtonElement>(".prozen-comment-delete-btn");
    deleteBtn?.addEventListener("click", () => {
      deleteAnchoredComment(this.doc, c.id);
    });

    const replyForm = card.querySelector<HTMLFormElement>(".prozen-reply-form");
    replyForm?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const input = replyForm.querySelector<HTMLInputElement>(".prozen-reply-input")!;
      const body = input.value.trim();
      if (!body) return;
      replyToAnchoredComment(this.doc, c.id, {
        body,
        author: this.getUser(),
      });
      input.value = "";
    });

    return card;
  }

  public destroy(): void {
    this.cancelHidePopoverTimer();
    if (this.resizeRaf !== null) {
      cancelAnimationFrame(this.resizeRaf);
      this.resizeRaf = null;
    }
    this.clearActiveHighlights();
    getCommentsArray(this.doc).unobserveDeep(this.onCommentsDeep);
    document.removeEventListener("mouseup", this.onSelectionUp);
    window.removeEventListener("resize", this.onWindowResize);
    document.removeEventListener("keydown", this.onDocumentKeyDown);
    document.removeEventListener("click", this.onDocumentClickOutsidePopover);
    this.drawerEl.remove();
    this.selectionBtnEl.remove();
    this.inlineComposerEl.remove();
    this.markersLayerEl.remove();
    this.highlightLayerEl.remove();
    this.popoverEl.remove();
  }
}
