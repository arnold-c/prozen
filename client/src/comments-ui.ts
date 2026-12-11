import {
  type ProzenCommentAnchor,
  type ProzenUserIdentity,
  MARKERS,
  Y,
  addAnchoredComment,
  deleteAnchoredComment,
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
  getUser: () => ProzenUserIdentity;
  getUserIdentity?: () => { name: string; color?: string; email?: string; verified: boolean };
  onUpdateDisplayName?: (name: string) => void;
  onOpen?: () => void;
  onJumpToFileLine: (file: string, line: number) => void;
  onCountChange?: (openCount: number, totalCount: number) => void;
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

/**
 * Real-time CRDT-backed Anchored Comments drawer + selection quick-comment button.
 * Works identically in local mode and on remote relay sessions for `host`, `editor`,
 * and `commenter` roles (and read-only for `viewer`).
 */
export class ProzenCommentsPanel {
  private readonly doc: Y.Doc;
  private canComment: boolean;
  private readonly getUser: () => ProzenUserIdentity;
  private readonly getUserIdentity?: () => { name: string; color?: string; email?: string; verified: boolean };
  private readonly onUpdateDisplayName?: (name: string) => void;
  private readonly onOpen?: () => void;
  private readonly onJumpToFileLine: (file: string, line: number) => void;
  private readonly onCountChange?: (openCount: number, totalCount: number) => void;

  public readonly drawerEl: HTMLDivElement;
  public readonly selectionBtnEl: HTMLButtonElement;

  private identityRowEl!: HTMLDivElement;
  private composerEl!: HTMLFormElement;
  private composerQuoteEl!: HTMLDivElement;
  private composerTextareaEl!: HTMLTextAreaElement;
  private listEl!: HTMLDivElement;
  private filter: "open" | "resolved" | "all" = "open";
  private openState = false;
  private pendingTarget: CommentTargetDraft | null = null;
  private readonly onCommentsDeep: () => void;
  private readonly onSelectionUp: () => void;

  constructor(options: CommentsPanelOptions) {
    this.doc = options.doc;
    this.canComment = options.canComment;
    this.getUser = options.getUser;
    this.getUserIdentity = options.getUserIdentity;
    this.onUpdateDisplayName = options.onUpdateDisplayName;
    this.onOpen = options.onOpen;
    this.onJumpToFileLine = options.onJumpToFileLine;
    this.onCountChange = options.onCountChange;

    this.drawerEl = this.createDrawer();
    this.selectionBtnEl = this.createSelectionButton();

    document.body.appendChild(this.drawerEl);
    document.body.appendChild(this.selectionBtnEl);

    this.onCommentsDeep = () => {
      this.renderComments();
    };
    getCommentsArray(this.doc).observeDeep(this.onCommentsDeep);

    this.onSelectionUp = () => {
      this.checkTextSelectionForComment();
    };
    document.addEventListener("mouseup", this.onSelectionUp);

    this.syncIdentityUI();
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

    el.querySelector(".prozen-composer-cancel")!.addEventListener("click", () => {
      this.clearDraft();
    });

    this.composerEl.addEventListener("submit", (ev) => {
      ev.preventDefault();
      this.submitDraft();
    });

    return el;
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
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const draft = this.pendingTarget;
      this.hideSelectionButton();
      if (draft) {
        this.startCommentDraft(draft);
      }
    });
    return btn;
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
    this.renderComments();
  }

  public close(): void {
    this.openState = false;
    this.drawerEl.classList.remove("open");
  }

  public toggle(): void {
    if (this.openState) this.close();
    else this.open();
  }

  public setCanComment(canComment: boolean): void {
    this.canComment = canComment;
    if (!canComment) {
      this.hideSelectionButton();
      this.clearDraft();
    }
    const hint = this.drawerEl.querySelector<HTMLElement>(".prozen-comments-hint");
    if (hint) {
      hint.textContent = canComment
        ? "Select prose text in the document to anchor a new comment."
        : "Read-only view of anchored comments.";
    }
    this.renderComments();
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

  public startCommentDraft(draft: CommentTargetDraft): void {
    if (!this.canComment) return;
    this.pendingTarget = draft;
    this.composerQuoteEl.textContent = `[${draft.file}:${draft.line}] "${draft.exactQuote}"`;
    this.composerEl.style.display = "";
    this.open();
    this.composerTextareaEl.focus();
  }

  private clearDraft(): void {
    this.pendingTarget = null;
    this.composerTextareaEl.value = "";
    this.composerEl.style.display = "none";
  }

  private submitDraft(): void {
    if (!this.canComment || !this.pendingTarget) return;
    const body = this.composerTextareaEl.value.trim();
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

  private hideSelectionButton(): void {
    this.selectionBtnEl.style.display = "none";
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
        `.prozen-drawer, .prozen-pill, .prozen-config-popover, #${MARKERS.editorSlotId}`,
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
    this.selectionBtnEl.style.display = "";
    this.selectionBtnEl.style.top = `${Math.max(8, rect.top - 34)}px`;
    this.selectionBtnEl.style.left = `${Math.max(8, Math.min(window.innerWidth - 110, rect.left))}px`;
  }

  public renderComments(): void {
    const all = listAnchoredComments(this.doc);
    const openCount = all.filter((c) => !c.resolved).length;
    this.onCountChange?.(openCount, all.length);

    const visible = all.filter((c) => {
      if (this.filter === "open") return !c.resolved;
      if (this.filter === "resolved") return c.resolved;
      return true;
    });

    this.listEl.innerHTML = "";
    if (visible.length === 0) {
      this.listEl.innerHTML = `<div class="prozen-drawer-empty">No ${
        this.filter === "all" ? "" : `${this.filter} `
      }comments yet.</div>`;
      return;
    }

    const filesMap = getFilesMap(this.doc);

    for (const c of visible) {
      this.listEl.appendChild(this.renderCommentCard(c, filesMap));
    }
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
      ${
        this.canComment
          ? `<div class="prozen-comment-actions">
               <button type="button" class="prozen-link-btn prozen-comment-resolve-btn">
                 ${c.resolved ? "Reopen" : "Resolve"}
               </button>
               <button type="button" class="prozen-link-btn danger prozen-comment-delete-btn">Delete</button>
             </div>
             <form class="prozen-reply-form">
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
    getCommentsArray(this.doc).unobserveDeep(this.onCommentsDeep);
    document.removeEventListener("mouseup", this.onSelectionUp);
    this.drawerEl.remove();
    this.selectionBtnEl.remove();
  }
}
