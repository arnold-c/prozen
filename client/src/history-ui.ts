import type {
  RelayBranchInfo,
  RelayHistoryPayload,
  RelayRevisionDetail,
  RelayRevisionSummary,
  SessionCapabilities,
} from "@prozen/shared";

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface HistoryPanelOptions {
  basePath: string;
  currentBranchId: string;
  capabilities: SessionCapabilities;
  fetchFn?: FetchLike;
  onPreviewSnapshot: (detail: RelayRevisionDetail) => void;
  onExitPreview: () => void;
  onSwitchBranch: (branchId: string) => void;
  onToast?: (message: string, tone?: "info" | "warn" | "error") => void;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 15) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  return `${diffDay}d ago`;
}

function renderUnifiedDiffHtml(diffText: string): string {
  if (!diffText.trim()) {
    return `<div class="prozen-diff-empty">No prose text changes in this revision.</div>`;
  }
  const lines = diffText.split("\n");
  return (
    `<pre class="prozen-diff-pre">` +
    lines
      .map((line) => {
        let cls = "ctx";
        if (line.startsWith("+++") || line.startsWith("---")) cls = "hdr";
        else if (line.startsWith("@@")) cls = "hunk";
        else if (line.startsWith("+")) cls = "add";
        else if (line.startsWith("-")) cls = "del";
        return `<span class="prozen-diff-line ${cls}">${escapeHtml(line)}</span>`;
      })
      .join("\n") +
    `</pre>`
  );
}

interface TreeRow {
  rev: RelayRevisionSummary;
  depth: number;
  branchHeads: string[];
}

export function buildRevisionTreeRows(history: RelayHistoryPayload): TreeRow[] {
  const childrenMap = new Map<string | null, RelayRevisionSummary[]>();
  for (const rev of history.revisions) {
    const parentKey = rev.parentId ?? null;
    const list = childrenMap.get(parentKey) ?? [];
    list.push(rev);
    childrenMap.set(parentKey, list);
  }
  for (const list of childrenMap.values()) {
    // Newest branches/revisions shown cleanly in chronological order beneath parent
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  const branchHeads = new Map<string, string[]>();
  for (const b of history.branches) {
    const list = branchHeads.get(b.headRevisionId) ?? [];
    list.push(b.id);
    branchHeads.set(b.headRevisionId, list);
  }

  const rows: TreeRow[] = [];
  const visited = new Set<string>();

  const walk = (rev: RelayRevisionSummary, depth: number) => {
    if (visited.has(rev.id)) return;
    visited.add(rev.id);
    rows.push({
      rev,
      depth,
      branchHeads: branchHeads.get(rev.id) ?? [],
    });
    const children = childrenMap.get(rev.id) ?? [];
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      // Keep linear same-branch commits at the same depth; indent fork branches
      const nextDepth = child.branchId === rev.branchId ? depth : depth + 1;
      walk(child, nextDepth);
    }
  };

  for (const root of childrenMap.get(null) ?? []) {
    walk(root, 0);
  }
  for (const rev of history.revisions) {
    if (!visited.has(rev.id)) walk(rev, 0);
  }

  // Show newest revisions first while preserving fork indentation cues
  return rows.reverse();
}

/**
 * Slide-over History, Diff, Time-Travel Preview, Rollback, and Branching drawer
 * backed by the relay's SQLite revision DAG endpoints (`/__prozen/history`, `/revisions/:id`,
 * `/checkpoints`, `/rollback`, `/branches`).
 */
export class ProzenHistoryPanel {
  private readonly basePath: string;
  private currentBranchId: string;
  private capabilities: SessionCapabilities;
  private readonly fetchFn: FetchLike;
  private readonly onPreviewSnapshot: (detail: RelayRevisionDetail) => void;
  private readonly onExitPreview: () => void;
  private readonly onSwitchBranch: (branchId: string) => void;
  private readonly onToast?: (message: string, tone?: "info" | "warn" | "error") => void;

  public readonly drawerEl: HTMLDivElement;
  public readonly previewBannerEl: HTMLDivElement;

  private branchSelectEl!: HTMLSelectElement;
  private checkpointFormEl!: HTMLFormElement;
  private checkpointInputEl!: HTMLInputElement;
  private listEl!: HTMLDivElement;
  private detailEl!: HTMLDivElement;
  private statusEl!: HTMLDivElement;

  private openState = false;
  private history: RelayHistoryPayload | null = null;
  private selectedRevId: string | null = null;
  private selectedDetail: RelayRevisionDetail | null = null;
  private previewingDetail: RelayRevisionDetail | null = null;
  private refreshPromise: Promise<void> | null = null;

  constructor(options: HistoryPanelOptions) {
    this.basePath = options.basePath.replace(/\/+$/, "");
    this.currentBranchId = options.currentBranchId;
    this.capabilities = options.capabilities;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.onPreviewSnapshot = options.onPreviewSnapshot;
    this.onExitPreview = options.onExitPreview;
    this.onSwitchBranch = options.onSwitchBranch;
    this.onToast = options.onToast;

    this.drawerEl = this.createDrawer();
    this.previewBannerEl = this.createPreviewBanner();

    document.body.appendChild(this.drawerEl);
    document.body.appendChild(this.previewBannerEl);
    this.syncCapabilityUI();
  }

  private apiUrl(path: string): string {
    return `${this.basePath}${path}`;
  }

  private createDrawer(): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "prozen-drawer prozen-history-drawer";
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Document History and Branches");
    el.innerHTML = `
      <div class="prozen-drawer-header">
        <div class="prozen-drawer-title">History &amp; Branches</div>
        <div class="prozen-drawer-header-actions">
          <button type="button" class="prozen-drawer-icon-btn prozen-history-refresh-btn" title="Refresh history">↻</button>
          <button type="button" class="prozen-drawer-icon-btn prozen-history-close-btn" title="Close">×</button>
        </div>
      </div>
      <div class="prozen-history-controls">
        <label class="prozen-drawer-field-label" for="prozen-branch-select">Active branch</label>
        <select id="prozen-branch-select" class="prozen-branch-select"></select>
        <form class="prozen-checkpoint-form">
          <input type="text" class="prozen-checkpoint-input" maxlength="120" placeholder="Save named checkpoint (optional note)…" />
          <button type="submit" class="prozen-primary-btn">Save</button>
        </form>
        <div class="prozen-drawer-status" style="display:none"></div>
      </div>
      <div class="prozen-history-body">
        <div class="prozen-history-list"></div>
        <div class="prozen-history-detail" style="display:none"></div>
      </div>
    `;

    this.branchSelectEl = el.querySelector<HTMLSelectElement>(".prozen-branch-select")!;
    this.checkpointFormEl = el.querySelector<HTMLFormElement>(".prozen-checkpoint-form")!;
    this.checkpointInputEl = el.querySelector<HTMLInputElement>(".prozen-checkpoint-input")!;
    this.listEl = el.querySelector<HTMLDivElement>(".prozen-history-list")!;
    this.detailEl = el.querySelector<HTMLDivElement>(".prozen-history-detail")!;
    this.statusEl = el.querySelector<HTMLDivElement>(".prozen-drawer-status")!;

    el.addEventListener("click", (ev) => ev.stopPropagation());

    el.querySelector(".prozen-history-close-btn")!.addEventListener("click", () => this.close());
    el.querySelector(".prozen-history-refresh-btn")!.addEventListener("click", () => {
      void this.refresh();
    });

    this.branchSelectEl.addEventListener("change", () => {
      const next = this.branchSelectEl.value;
      if (next && next !== this.currentBranchId) {
        this.onSwitchBranch(next);
      }
    });

    this.checkpointFormEl.addEventListener("submit", (ev) => {
      ev.preventDefault();
      void this.saveCheckpoint(this.checkpointInputEl.value.trim());
    });

    return el;
  }

  private createPreviewBanner(): HTMLDivElement {
    const banner = document.createElement("div");
    banner.className = "prozen-preview-banner";
    banner.style.display = "none";
    banner.innerHTML = `
      <span class="prozen-preview-banner-text"></span>
      <span class="prozen-preview-banner-actions">
        <button type="button" class="prozen-btn prozen-preview-restore-btn">Restore here</button>
        <button type="button" class="prozen-btn prozen-preview-branch-btn">Branch from here</button>
        <button type="button" class="prozen-btn active prozen-preview-exit-btn">Exit preview</button>
      </span>
    `;
    banner.addEventListener("click", (ev) => ev.stopPropagation());

    banner.querySelector(".prozen-preview-exit-btn")!.addEventListener("click", () => {
      this.exitPreview();
    });
    banner.querySelector(".prozen-preview-restore-btn")!.addEventListener("click", () => {
      if (this.previewingDetail) {
        void this.rollbackTo(this.previewingDetail.revision.id);
      }
    });
    banner.querySelector(".prozen-preview-branch-btn")!.addEventListener("click", () => {
      if (this.previewingDetail) {
        this.open();
        this.selectedRevId = this.previewingDetail.revision.id;
        this.selectedDetail = this.previewingDetail;
        this.renderDetail();
        const input = this.detailEl.querySelector<HTMLInputElement>(".prozen-new-branch-input");
        input?.focus();
      }
    });
    return banner;
  }

  public isOpen(): boolean {
    return this.openState;
  }

  public open(): void {
    this.openState = true;
    this.drawerEl.classList.add("open");
    void this.refresh();
  }

  public close(): void {
    this.openState = false;
    this.drawerEl.classList.remove("open");
  }

  public toggle(): void {
    if (this.openState) this.close();
    else this.open();
  }

  public updateCapabilities(capabilities: SessionCapabilities): void {
    this.capabilities = capabilities;
    this.syncCapabilityUI();
    if (this.selectedDetail) {
      this.renderDetail();
    }
  }

  public updateBranches(branches: RelayBranchInfo[], currentBranchId?: string): void {
    if (currentBranchId) this.currentBranchId = currentBranchId;
    this.renderBranchOptions(branches);
    if (this.openState) {
      void this.refresh();
    }
  }

  private syncCapabilityUI(): void {
    this.checkpointFormEl.style.display = this.capabilities.canCheckpoint ? "" : "none";
    const restoreBannerBtn =
      this.previewBannerEl.querySelector<HTMLButtonElement>(".prozen-preview-restore-btn");
    const branchBannerBtn =
      this.previewBannerEl.querySelector<HTMLButtonElement>(".prozen-preview-branch-btn");
    if (restoreBannerBtn) {
      restoreBannerBtn.style.display = this.capabilities.canRollback ? "" : "none";
    }
    if (branchBannerBtn) {
      branchBannerBtn.style.display = this.capabilities.canBranch ? "" : "none";
    }
  }

  private setStatus(msg: string | null, isError = false): void {
    if (!msg) {
      this.statusEl.style.display = "none";
      this.statusEl.textContent = "";
      this.statusEl.classList.remove("error");
      return;
    }
    this.statusEl.style.display = "";
    this.statusEl.textContent = msg;
    this.statusEl.classList.toggle("error", isError);
  }

  public async refresh(): Promise<void> {
    if (this.refreshPromise) return this.refreshPromise;
    this.setStatus("Loading history…");
    const task = (async () => {
      try {
        const res = await this.fetchFn(this.apiUrl("/__prozen/history"), {
          credentials: "same-origin",
        });
        if (!res.ok) {
          throw new Error(`Failed to load history (${res.status})`);
        }
        this.history = (await res.json()) as RelayHistoryPayload;
        this.setStatus(null);
        this.renderBranchOptions(this.history.branches);
        this.renderRevisionList();
      } catch (err) {
        this.setStatus(err instanceof Error ? err.message : String(err), true);
      } finally {
        this.refreshPromise = null;
      }
    })();
    this.refreshPromise = task;
    return task;
  }

  private renderBranchOptions(branches: RelayBranchInfo[]): void {
    this.branchSelectEl.innerHTML = "";
    for (const b of branches) {
      const opt = document.createElement("option");
      opt.value = b.id;
      opt.textContent = `${b.name} (${b.id})`;
      opt.selected = b.id === this.currentBranchId;
      this.branchSelectEl.appendChild(opt);
    }
  }

  private renderRevisionList(): void {
    this.listEl.innerHTML = "";
    if (!this.history || this.history.revisions.length === 0) {
      this.listEl.innerHTML = `<div class="prozen-drawer-empty">No revisions recorded yet.</div>`;
      return;
    }

    const rows = buildRevisionTreeRows(this.history);
    for (const row of rows) {
      const { rev, depth, branchHeads } = row;
      const item = document.createElement("button");
      item.type = "button";
      item.className = "prozen-rev-item";
      item.dataset.revId = rev.id;
      if (rev.id === this.selectedRevId) item.classList.add("selected");
      if (rev.branchId === this.currentBranchId) item.classList.add("current-branch");
      item.style.paddingLeft = `${10 + Math.min(depth, 4) * 14}px`;

      const branchTags = branchHeads
        .map((id) => `<span class="prozen-rev-branch-tag">${escapeHtml(id)}</span>`)
        .join("");
      const authorLabel = rev.authors.length > 0 ? rev.authors.join(", ") : "unknown";
      const statsLabel = `+${rev.stats.linesAdded}/-${rev.stats.linesRemoved}`;
      const msgHtml = rev.message
        ? `<div class="prozen-rev-msg">${escapeHtml(rev.message)}</div>`
        : "";
      const forkPrefix = depth > 0 ? `<span class="prozen-rev-tree-branch">↳</span>` : "";

      item.innerHTML = `
        <div class="prozen-rev-top">
          ${forkPrefix}
          <span class="prozen-rev-kind kind-${escapeHtml(rev.kind)}">${escapeHtml(rev.kind)}</span>
          <span class="prozen-rev-id">${escapeHtml(rev.id)}</span>
          ${branchTags}
          <span class="prozen-rev-stats">${escapeHtml(statsLabel)}</span>
        </div>
        ${msgHtml}
        <div class="prozen-rev-meta">
          <span class="prozen-rev-author">${escapeHtml(authorLabel)}</span>
          <span class="prozen-rev-time">${escapeHtml(formatRelativeTime(rev.createdAt))}</span>
        </div>
      `;

      item.addEventListener("click", () => {
        void this.selectRevision(rev.id);
      });

      this.listEl.appendChild(item);
    }
  }

  public async selectRevision(revId: string): Promise<void> {
    this.selectedRevId = revId;
    this.renderRevisionList();
    this.detailEl.style.display = "";
    this.detailEl.innerHTML = `<div class="prozen-drawer-empty">Loading revision diff…</div>`;

    try {
      const res = await this.fetchFn(
        this.apiUrl(`/__prozen/revisions/${encodeURIComponent(revId)}`),
        { credentials: "same-origin" },
      );
      if (!res.ok) {
        throw new Error(`Failed to load revision (${res.status})`);
      }
      this.selectedDetail = (await res.json()) as RelayRevisionDetail;
      this.renderDetail();
    } catch (err) {
      this.detailEl.innerHTML = `<div class="prozen-drawer-status error">${escapeHtml(
        err instanceof Error ? err.message : String(err),
      )}</div>`;
    }
  }

  private renderDetail(): void {
    const detail = this.selectedDetail;
    if (!detail) {
      this.detailEl.style.display = "none";
      return;
    }

    const rev = detail.revision;
    const isPreviewingThis = this.previewingDetail?.revision.id === rev.id;
    const diffSections = detail.diffs
      .filter((d) => d.unifiedDiff.trim().length > 0)
      .map(
        (d) => `
          <div class="prozen-diff-file">
            <div class="prozen-diff-file-hdr">${escapeHtml(d.file)} (+${d.added}/-${d.removed})</div>
            ${renderUnifiedDiffHtml(d.unifiedDiff)}
          </div>
        `,
      )
      .join("");

    this.detailEl.style.display = "";
    this.detailEl.innerHTML = `
      <div class="prozen-detail-header">
        <div>
          <strong>${escapeHtml(rev.id)}</strong>
          <span class="prozen-rev-kind kind-${escapeHtml(rev.kind)}">${escapeHtml(rev.kind)}</span>
        </div>
        <button type="button" class="prozen-drawer-icon-btn prozen-detail-close-btn" title="Close diff">×</button>
      </div>
      <div class="prozen-detail-actions">
        <button type="button" class="prozen-secondary-btn prozen-detail-preview-btn">
          ${isPreviewingThis ? "Exit preview" : "Preview version"}
        </button>
        ${
          this.capabilities.canRollback
            ? `<button type="button" class="prozen-secondary-btn prozen-detail-restore-btn">Restore on ${escapeHtml(this.currentBranchId)}</button>`
            : ""
        }
      </div>
      ${
        this.capabilities.canBranch
          ? `<form class="prozen-new-branch-form">
               <input type="text" class="prozen-new-branch-input" maxlength="40" placeholder="New branch name from ${escapeHtml(rev.id)}…" />
               <button type="submit" class="prozen-secondary-btn">Branch</button>
             </form>`
          : ""
      }
      <div class="prozen-detail-diffs">
        ${diffSections || `<div class="prozen-diff-empty">No prose diff from parent revision.</div>`}
      </div>
    `;

    this.detailEl.querySelector(".prozen-detail-close-btn")!.addEventListener("click", () => {
      this.selectedRevId = null;
      this.selectedDetail = null;
      this.detailEl.style.display = "none";
      this.renderRevisionList();
    });

    this.detailEl.querySelector(".prozen-detail-preview-btn")!.addEventListener("click", () => {
      if (this.previewingDetail?.revision.id === rev.id) {
        this.exitPreview();
      } else {
        this.enterPreview(detail);
      }
    });

    const restoreBtn = this.detailEl.querySelector<HTMLButtonElement>(".prozen-detail-restore-btn");
    restoreBtn?.addEventListener("click", () => {
      void this.rollbackTo(rev.id);
    });

    const branchForm = this.detailEl.querySelector<HTMLFormElement>(".prozen-new-branch-form");
    branchForm?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const input = branchForm.querySelector<HTMLInputElement>(".prozen-new-branch-input")!;
      const name = input.value.trim();
      if (!name) return;
      void this.createBranchFrom(rev.id, name);
    });
  }

  public enterPreview(detail: RelayRevisionDetail): void {
    this.previewingDetail = detail;
    const rev = detail.revision;
    const textEl = this.previewBannerEl.querySelector(".prozen-preview-banner-text")!;
    textEl.textContent = `Time-travel preview: ${rev.id} (${rev.kind}${rev.message ? ` — "${rev.message}"` : ""}) — read-only`;
    this.previewBannerEl.style.display = "";
    this.syncCapabilityUI();
    this.onPreviewSnapshot(detail);
    this.renderDetail();
  }

  public exitPreview(): void {
    if (!this.previewingDetail) return;
    this.previewingDetail = null;
    this.previewBannerEl.style.display = "none";
    this.onExitPreview();
    if (this.selectedDetail) this.renderDetail();
  }

  public async saveCheckpoint(message?: string): Promise<void> {
    if (!this.capabilities.canCheckpoint) return;
    this.setStatus("Saving checkpoint…");
    try {
      const res = await this.fetchFn(this.apiUrl("/__prozen/checkpoints"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          branchId: this.currentBranchId,
          message: message || undefined,
          force: true,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Checkpoint failed (${res.status})`);
      }
      this.checkpointInputEl.value = "";
      this.setStatus(null);
      this.onToast?.("Saved named checkpoint", "info");
      await this.refresh();
    } catch (err) {
      this.setStatus(err instanceof Error ? err.message : String(err), true);
    }
  }

  public async rollbackTo(targetRevId: string): Promise<void> {
    if (!this.capabilities.canRollback) return;
    this.setStatus(`Restoring ${targetRevId}…`);
    try {
      const res = await this.fetchFn(this.apiUrl("/__prozen/rollback"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          branchId: this.currentBranchId,
          targetRevId,
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Rollback failed (${res.status})`);
      }
      this.exitPreview();
      this.setStatus(null);
      this.onToast?.(`Restored ${this.currentBranchId} to ${targetRevId}`, "info");
      await this.refresh();
    } catch (err) {
      this.setStatus(err instanceof Error ? err.message : String(err), true);
    }
  }

  public async createBranchFrom(fromRevId: string, name: string): Promise<void> {
    if (!this.capabilities.canBranch) return;
    this.setStatus(`Creating branch "${name}"…`);
    try {
      const res = await this.fetchFn(this.apiUrl("/__prozen/branches"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, fromRevId }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Branch creation failed (${res.status})`);
      }
      const data = (await res.json()) as { branch: RelayBranchInfo };
      this.setStatus(null);
      this.onToast?.(`Created branch "${data.branch.name}"`, "info");
      this.onSwitchBranch(data.branch.id);
    } catch (err) {
      this.setStatus(err instanceof Error ? err.message : String(err), true);
    }
  }

  public destroy(): void {
    this.drawerEl.remove();
    this.previewBannerEl.remove();
  }
}
