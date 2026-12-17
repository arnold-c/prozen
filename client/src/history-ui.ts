import type {
  RelayBranchInfo,
  RelayBranchPeerPresence,
  RelayHistoryPayload,
  RelayRevisionDetail,
  RelayRevisionSummary,
  SessionCapabilities,
  WorkingCopyDiffSummary,
} from "@prozen/shared";

export const WORKING_COPY_REV_ID = "@working";

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type HistoryViewMode = "timeline" | "graph";

export const HISTORY_KEEP_OPEN_KEY = "prozen:keepHistoryOpen";
export const HISTORY_VIEW_MODE_KEY = "prozen:historyViewMode";

export interface HistoryPanelOptions {
  basePath: string;
  currentBranchId: string;
  capabilities: SessionCapabilities;
  /** `"local"` (local jj/git dev server) or `"relay"` (hosted collaboration session) */
  mode?: "local" | "relay";
  fetchFn?: FetchLike;
  getUserIdentity?: () => { name: string; color?: string; email?: string; verified: boolean };
  onUpdateDisplayName?: (name: string) => void;
  onOpen?: () => void;
  onPreviewSnapshot: (detail: RelayRevisionDetail) => void;
  onExitPreview: () => void;
  onSwitchBranch: (branchId: string, options?: { keepHistoryOpen?: boolean }) => void | Promise<void>;
  onBranchActivated?: (branchId: string, branches: RelayBranchInfo[]) => void;
  onToast?: (message: string, tone?: "info" | "warn" | "error") => void;
}

const LANE_COLORS = [
  "#2563eb", // blue (primary/active)
  "#10b981", // emerald
  "#8b5cf6", // violet
  "#f59e0b", // amber
  "#ec4899", // pink
  "#06b6d4", // cyan
  "#ef4444", // rose/red
];

function laneColor(lane: number): string {
  return LANE_COLORS[lane % LANE_COLORS.length]!;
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

function formatExactTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Date(ts).toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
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

// --- Pure Layout Helpers (Exported & Thoroughly Unit-Testable) ---

export interface NestedBranchFork {
  branch: RelayBranchInfo;
  /** Number of commits on this branch after its fork point */
  commitCount: number;
  /** Color consistent with the branch's graph lane */
  color: string;
  /** True when forked directly from this revision (false if nested via an intermediate branch) */
  direct: boolean;
}

export interface ActiveBranchTimelineRow {
  rev: RelayRevisionSummary;
  isCurrentHead: boolean;
  /** Alternative branches originating at this revision (depth 1 relative to the active branch) */
  nestedBranches: NestedBranchFork[];
}

export interface ActiveBranchTimeline {
  activeBranch: RelayBranchInfo | null;
  currentHeadRevId: string | null;
  rows: ActiveBranchTimelineRow[];
}

/**
 * Compute the default History timeline:
 * - Includes ONLY revisions along the active branch's lineage (from HEAD back to root, newest first).
 * - Nests alternative branch tags at depth 1 inside their originating node on the active lineage
 *   so the user sees where every other branch diverges without cluttering the active branch's list.
 */
export function buildActiveBranchTimeline(
  history: RelayHistoryPayload,
  activeBranchId: string,
): ActiveBranchTimeline {
  const revById = new Map(history.revisions.map((r) => [r.id, r]));
  const activeBranch =
    history.branches.find((b) => b.id === activeBranchId) ??
    history.branches.find((b) => b.id === "main") ??
    history.branches[0] ??
    null;

  const lineage: RelayRevisionSummary[] = [];
  const lineageSet = new Set<string>();

  if (activeBranch) {
    let curId: string | null = activeBranch.headRevisionId;
    while (curId && !lineageSet.has(curId)) {
      const rev = revById.get(curId);
      if (!rev) break;
      lineage.push(rev);
      lineageSet.add(rev.id);
      curId = rev.parentId;
    }
  } else {
    // Fallback if branches list is empty
    const sorted = [...history.revisions].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const r of sorted) {
      lineage.push(r);
      lineageSet.add(r.id);
    }
  }

  // Assign deterministic colors matching the Git graph lanes
  const orderedBranches = orderBranchesForLanes(history.branches, activeBranch?.id ?? activeBranchId);
  const colorByBranchId = new Map<string, string>();
  orderedBranches.forEach((b, idx) => colorByBranchId.set(b.id, laneColor(idx)));

  // Map each alternative branch to its exact lowest common ancestor (LCA) on the active lineage
  const nestedByRevId = new Map<string, NestedBranchFork[]>();
  for (const b of orderedBranches) {
    if (activeBranch && b.id === activeBranch.id) continue;

    // Walk up from `b.headRevisionId` until hitting the first revision on the active lineage.
    // This finds the true divergence point even when viewing a feature branch relative to `main`
    // (whose `baseRevisionId` is the initial root rather than the feature branch's fork point).
    let anchorRevId: string | null = null;
    let commitCount = 0;
    const seenWalk = new Set<string>();
    let walk: string | null = b.headRevisionId;
    while (walk && !seenWalk.has(walk)) {
      seenWalk.add(walk);
      if (lineageSet.has(walk)) {
        anchorRevId = walk;
        break;
      }
      const rev = revById.get(walk);
      if (!rev) break;
      commitCount++;
      walk = rev.parentId;
    }

    if (!anchorRevId && lineage.length > 0) {
      // Fallback: attach to root if disconnected
      anchorRevId = lineage[lineage.length - 1]!.id;
    }
    if (!anchorRevId) continue;

    const direct =
      anchorRevId === b.baseRevisionId ||
      (activeBranch !== null && anchorRevId === activeBranch.baseRevisionId);

    const list = nestedByRevId.get(anchorRevId) ?? [];
    list.push({
      branch: b,
      commitCount,
      color: colorByBranchId.get(b.id) ?? laneColor(1),
      direct,
    });
    nestedByRevId.set(anchorRevId, list);
  }

  const headId = activeBranch?.headRevisionId ?? lineage[0]?.id ?? null;
  const rows: ActiveBranchTimelineRow[] = lineage.map((rev) => ({
    rev,
    isCurrentHead: rev.id === headId,
    nestedBranches: nestedByRevId.get(rev.id) ?? [],
  }));

  return {
    activeBranch,
    currentHeadRevId: headId,
    rows,
  };
}

function orderBranchesForLanes(
  branches: RelayBranchInfo[],
  activeBranchId: string,
): RelayBranchInfo[] {
  return [...branches].sort((a, b) => {
    if (a.id === activeBranchId) return -1;
    if (b.id === activeBranchId) return 1;
    if (a.id === "main") return -1;
    if (b.id === "main") return 1;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

export interface GitGraphRowSegment {
  kind: "vertical-full" | "vertical-top" | "vertical-bottom" | "curve-in";
  fromLane: number;
  toLane: number;
  color: string;
}

export interface GitGraphRow {
  rowIndex: number;
  rev: RelayRevisionSummary;
  lane: number;
  color: string;
  isCurrentHead: boolean;
  branchHeads: Array<{ branch: RelayBranchInfo; color: string; isActive: boolean }>;
  segments: GitGraphRowSegment[];
}

export interface GitGraphLayout {
  laneCount: number;
  branches: Array<{ branch: RelayBranchInfo; lane: number; color: string; isActive: boolean }>;
  rows: GitGraphRow[];
}

/**
 * Compute a GitKraken-style multi-lane node & edge graph layout across ALL branches.
 *
 * Guarantees topological ordering (every child row sits above its parent row) and emits
 * per-row vertical rail segments + smooth incoming curves so expanding inline change
 * details beneath ANY node never breaks graph geometry.
 */
export function computeGitGraphLayout(
  history: RelayHistoryPayload,
  activeBranchId: string,
): GitGraphLayout {
  const orderedBranches = orderBranchesForLanes(history.branches, activeBranchId);
  const laneByBranchId = new Map<string, number>();
  const colorByBranchId = new Map<string, string>();
  orderedBranches.forEach((b, idx) => {
    laneByBranchId.set(b.id, idx);
    colorByBranchId.set(b.id, laneColor(idx));
  });

  // Also ensure any historical branchId present only on revisions gets a stable lane
  let nextLane = orderedBranches.length;
  for (const rev of history.revisions) {
    if (!laneByBranchId.has(rev.branchId)) {
      laneByBranchId.set(rev.branchId, nextLane);
      colorByBranchId.set(rev.branchId, laneColor(nextLane));
      nextLane++;
    }
  }
  const laneCount = Math.max(1, nextLane);

  const activeBranch =
    history.branches.find((b) => b.id === activeBranchId) ?? orderedBranches[0] ?? null;
  const activeHeadId = activeBranch?.headRevisionId ?? null;

  // Topological sort: tips/children first (top), roots last (bottom), newest first on ties
  const revById = new Map(history.revisions.map((r) => [r.id, r]));
  const childCount = new Map<string, number>();
  for (const rev of history.revisions) {
    childCount.set(rev.id, 0);
  }
  for (const rev of history.revisions) {
    if (rev.parentId && childCount.has(rev.parentId)) {
      childCount.set(rev.parentId, (childCount.get(rev.parentId) ?? 0) + 1);
    }
  }

  const ready: RelayRevisionSummary[] = history.revisions.filter(
    (r) => (childCount.get(r.id) ?? 0) === 0,
  );
  const sortReady = () => {
    ready.sort((a, b) => {
      // Newest revisions first; break ties favoring active branch lane
      const cmp = b.createdAt.localeCompare(a.createdAt);
      if (cmp !== 0) return cmp;
      return (laneByBranchId.get(a.branchId) ?? 99) - (laneByBranchId.get(b.branchId) ?? 99);
    });
  };
  sortReady();

  const sortedRevs: RelayRevisionSummary[] = [];
  const placed = new Set<string>();

  while (ready.length > 0) {
    const rev = ready.shift()!;
    if (placed.has(rev.id)) continue;
    placed.add(rev.id);
    sortedRevs.push(rev);

    if (rev.parentId && revById.has(rev.parentId)) {
      const rem = (childCount.get(rev.parentId) ?? 1) - 1;
      childCount.set(rev.parentId, rem);
      if (rem <= 0 && !placed.has(rev.parentId)) {
        ready.push(revById.get(rev.parentId)!);
        sortReady();
      }
    }
  }

  // Fallback for any disconnected/cyclic items
  for (const rev of history.revisions) {
    if (!placed.has(rev.id)) {
      sortedRevs.push(rev);
    }
  }

  const rowIdxByRevId = new Map<string, number>();
  sortedRevs.forEach((rev, idx) => rowIdxByRevId.set(rev.id, idx));

  const headsByRevId = new Map<
    string,
    Array<{ branch: RelayBranchInfo; color: string; isActive: boolean }>
  >();
  for (const b of orderedBranches) {
    const list = headsByRevId.get(b.headRevisionId) ?? [];
    list.push({
      branch: b,
      color: colorByBranchId.get(b.id) ?? laneColor(0),
      isActive: b.id === (activeBranch?.id ?? activeBranchId),
    });
    headsByRevId.set(b.headRevisionId, list);
  }

  const rows: GitGraphRow[] = sortedRevs.map((rev, rowIndex) => {
    const lane = laneByBranchId.get(rev.branchId) ?? 0;
    const color = colorByBranchId.get(rev.branchId) ?? laneColor(lane);
    return {
      rowIndex,
      rev,
      lane,
      color,
      isCurrentHead: rev.id === activeHeadId,
      branchHeads: headsByRevId.get(rev.id) ?? [],
      segments: [],
    };
  });

  // Deduplicated segment emitter per row
  const rowSegKeys = rows.map(() => new Set<string>());
  const addSeg = (rowIdx: number, seg: GitGraphRowSegment) => {
    const key = `${seg.kind}:${seg.fromLane}:${seg.toLane}:${seg.color}`;
    if (rowSegKeys[rowIdx]!.has(key)) return;
    rowSegKeys[rowIdx]!.add(key);
    rows[rowIdx]!.segments.push(seg);
  };

  for (const row of rows) {
    const parentId = row.rev.parentId;
    if (!parentId) continue;
    const parentIdx = rowIdxByRevId.get(parentId);
    if (parentIdx === undefined || parentIdx <= row.rowIndex) continue;

    const parentRow = rows[parentIdx]!;
    const childLane = row.lane;
    const parentLane = parentRow.lane;
    const edgeColor = row.color;

    // 1. Child row: downward rail from center to bottom
    addSeg(row.rowIndex, {
      kind: "vertical-bottom",
      fromLane: childLane,
      toLane: childLane,
      color: edgeColor,
    });

    // 2. Intermediate rows: straight vertical pass-through on child's lane
    for (let k = row.rowIndex + 1; k < parentIdx; k++) {
      addSeg(k, {
        kind: "vertical-full",
        fromLane: childLane,
        toLane: childLane,
        color: edgeColor,
      });
    }

    // 3. Parent row: straight top-half (same lane) OR smooth GitKraken curve into parent node
    if (childLane === parentLane) {
      addSeg(parentIdx, {
        kind: "vertical-top",
        fromLane: parentLane,
        toLane: parentLane,
        color: edgeColor,
      });
    } else {
      addSeg(parentIdx, {
        kind: "curve-in",
        fromLane: childLane,
        toLane: parentLane,
        color: edgeColor,
      });
    }
  }

  return {
    laneCount,
    branches: orderedBranches.map((b, idx) => ({
      branch: b,
      lane: idx,
      color: laneColor(idx),
      isActive: b.id === (activeBranch?.id ?? activeBranchId),
    })),
    rows,
  };
}

function renderGraphRowSvg(row: GitGraphRow, laneCount: number, isCurrent: boolean): string {
  const laneStep = 18;
  const padLeft = 14;
  const rowH = 42;
  const midY = 21;
  const width = Math.max(32, padLeft * 2 + Math.max(0, laneCount - 1) * laneStep);
  const laneX = (l: number) => padLeft + l * laneStep;

  const paths: string[] = [];
  for (const seg of row.segments) {
    const x1 = laneX(seg.fromLane);
    const x2 = laneX(seg.toLane);
    if (seg.kind === "vertical-full") {
      paths.push(
        `<line x1="${x1}" y1="0" x2="${x1}" y2="${rowH}" stroke="${seg.color}" stroke-width="2.2" stroke-linecap="round" />`,
      );
    } else if (seg.kind === "vertical-top") {
      paths.push(
        `<line x1="${x1}" y1="0" x2="${x1}" y2="${midY}" stroke="${seg.color}" stroke-width="2.2" stroke-linecap="round" />`,
      );
    } else if (seg.kind === "vertical-bottom") {
      paths.push(
        `<line x1="${x1}" y1="${midY}" x2="${x1}" y2="${rowH}" stroke="${seg.color}" stroke-width="2.2" stroke-linecap="round" />`,
      );
    } else if (seg.kind === "curve-in") {
      // Smooth cubic Bézier curve from upper branch rail into the parent node
      paths.push(
        `<path d="M ${x1} 0 C ${x1} 15, ${x2} 8, ${x2} ${midY}" fill="none" stroke="${seg.color}" stroke-width="2.2" stroke-linecap="round" />`,
      );
    }
  }

  const cx = laneX(row.lane);
  const halo = isCurrent
    ? `<circle cx="${cx}" cy="${midY}" r="8.5" fill="${row.color}" opacity="0.22" />`
    : "";
  const nodeR = isCurrent ? 5.5 : 4.6;
  const strokeW = isCurrent ? 2.5 : 2;
  const fill = isCurrent ? row.color : "#ffffff";

  return `<svg class="prozen-graph-svg" width="${width}" height="${rowH}" viewBox="0 0 ${width} ${rowH}" aria-hidden="true">
    ${paths.join("")}
    ${halo}
    <circle class="prozen-graph-node-dot" cx="${cx}" cy="${midY}" r="${nodeR}" fill="${fill}" stroke="${row.color}" stroke-width="${strokeW}" />
  </svg>`;
}

const FORK_TREE_ICON_SVG = `<svg class="prozen-forks-tree-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <circle cx="4.5" cy="3.5" r="2" stroke="currentColor" stroke-width="1.6" />
  <circle cx="4.5" cy="12.5" r="2" stroke="currentColor" stroke-width="1.6" />
  <circle cx="11.5" cy="6.5" r="2" stroke="currentColor" stroke-width="1.6" />
  <path d="M4.5 5.5V10.5M4.5 10.5C4.5 8.5 11.5 9.5 11.5 8.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
</svg>`;

function describePeerPresence(peer: RelayBranchPeerPresence): string {
  const who = peer.email ? `${peer.name} (${peer.email})` : peer.name;
  if (peer.editing) {
    return `${who} — editing ${peer.editing.file}:${peer.editing.startLine}`;
  }
  return `${who} — viewing`;
}

function renderPeerChipsHtml(peers: RelayBranchPeerPresence[], compact = false): string {
  if (peers.length === 0) return "";
  const sorted = [...peers].sort((a, b) => Number(Boolean(b.editing)) - Number(Boolean(a.editing)));
  if (compact) {
    return (
      `<span class="prozen-branch-peers-compact">` +
      sorted
        .slice(0, 4)
        .map((p) => {
          const initial = (p.name.trim()[0] || "?").toUpperCase();
          return `<span class="prozen-branch-peer-dot${p.editing ? " editing" : ""}" style="background:${escapeHtml(
            p.color,
          )}" title="${escapeHtml(describePeerPresence(p))}">${escapeHtml(initial)}</span>`;
        })
        .join("") +
      `</span>`
    );
  }
  return (
    `<div class="prozen-branch-peers-row">` +
    sorted
      .map((p) => {
        const loc = p.editing ? `editing ${p.editing.file}:${p.editing.startLine}` : "viewing";
        return `<span class="prozen-branch-peer-chip${p.editing ? " editing" : ""}" style="--prozen-peer-color:${escapeHtml(
          p.color,
        )}" title="${escapeHtml(describePeerPresence(p))}"><span class="prozen-peer-pulse-dot"></span><strong>${escapeHtml(
          p.name,
        )}</strong> <span class="prozen-peer-loc">${escapeHtml(loc)}</span></span>`;
      })
      .join("") +
    `</div>`
  );
}

/**
 * Slide-over History, Inline Change Details, Active-Branch Lineage, GitKraken-style
 * Branch Graph, Time-Travel Preview, Rollback, and Branching drawer.
 */
export class ProzenHistoryPanel {
  private readonly basePath: string;
  private currentBranchId: string;
  private capabilities: SessionCapabilities;
  private readonly mode: "local" | "relay";
  private readonly fetchFn: FetchLike;
  private readonly getUserIdentity?: () => { name: string; color?: string; email?: string; verified: boolean };
  private readonly onUpdateDisplayName?: (name: string) => void;
  private readonly onOpen?: () => void;
  private readonly onPreviewSnapshot: (detail: RelayRevisionDetail) => void;
  private readonly onExitPreview: () => void;
  private readonly onSwitchBranch: (branchId: string, options?: { keepHistoryOpen?: boolean }) => void | Promise<void>;
  private readonly onBranchActivated?: (branchId: string, branches: RelayBranchInfo[]) => void;
  private readonly onToast?: (message: string, tone?: "info" | "warn" | "error") => void;

  public readonly drawerEl: HTMLDivElement;
  public readonly previewBannerEl: HTMLDivElement;
  public readonly tooltipEl: HTMLDivElement;

  private branchSelectEl!: HTMLSelectElement;
  private currentBandEl!: HTMLDivElement;
  private identityRowEl!: HTMLDivElement;
  private checkpointFormEl!: HTMLFormElement;
  private checkpointInputEl!: HTMLInputElement;
  private listEl!: HTMLDivElement;
  private statusEl!: HTMLDivElement;

  private openState = false;
  private viewMode: HistoryViewMode = "timeline";
  private history: RelayHistoryPayload | null = null;
  private activePeers: RelayBranchPeerPresence[] = [];
  private selectedRevId: string | null = null;
  private selectedDetail: RelayRevisionDetail | null = null;
  private detailLoadingRevId: string | null = null;
  private detailError: string | null = null;
  private detailCache = new Map<string, RelayRevisionDetail>();
  private previewingDetail: RelayRevisionDetail | null = null;
  private refreshPromise: Promise<void> | null = null;

  constructor(options: HistoryPanelOptions) {
    this.basePath = options.basePath.replace(/\/+$/, "");
    this.currentBranchId = options.currentBranchId;
    this.capabilities = options.capabilities;
    this.mode = options.mode ?? "relay";
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.getUserIdentity = options.getUserIdentity;
    this.onUpdateDisplayName = options.onUpdateDisplayName;
    this.onOpen = options.onOpen;
    this.onPreviewSnapshot = options.onPreviewSnapshot;
    this.onExitPreview = options.onExitPreview;
    this.onSwitchBranch = options.onSwitchBranch;
    this.onBranchActivated = options.onBranchActivated;
    this.onToast = options.onToast;

    try {
      const savedMode = sessionStorage.getItem(HISTORY_VIEW_MODE_KEY);
      if (savedMode === "graph" || savedMode === "timeline") {
        this.viewMode = savedMode;
      }
    } catch {
      // Ignore storage errors
    }

    this.drawerEl = this.createDrawer();
    this.previewBannerEl = this.createPreviewBanner();
    this.tooltipEl = this.createGraphTooltip();

    document.body.appendChild(this.drawerEl);
    document.body.appendChild(this.previewBannerEl);
    document.body.appendChild(this.tooltipEl);
    this.syncViewModeTabs();
    this.syncIdentityUI();
    this.syncCapabilityUI();
  }

  private mutationHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const id = this.getUserIdentity?.();
    if (id && !id.verified && id.name && id.name !== "You") {
      headers["X-Prozen-User-Name"] = id.name;
    }
    return headers;
  }

  public syncIdentityUI(): void {
    if (this.mode === "local") {
      this.identityRowEl.style.display = "none";
      return;
    }
    const id = this.getUserIdentity?.();
    if (!id) {
      this.identityRowEl.style.display = "none";
      return;
    }
    this.identityRowEl.style.display = "";
    const dot = id.color
      ? `<span class="prozen-author-dot" style="background:${escapeHtml(id.color)}"></span>`
      : "";

    if (id.verified && id.email) {
      let input = this.identityRowEl.querySelector<HTMLInputElement>(".prozen-identity-name-input");
      if (!input || this.identityRowEl.dataset.verifiedEmail !== id.email) {
        this.identityRowEl.dataset.verifiedEmail = id.email;
        this.identityRowEl.innerHTML = `
          <span class="prozen-identity-badge verified">
            Signed in as <strong>${escapeHtml(id.email)}</strong>
          </span>
          <label class="prozen-drawer-field-label prozen-identity-label" for="prozen-history-name-input">${dot}<span>Display name (label only)</span></label>
          <input id="prozen-history-name-input" class="prozen-checkpoint-input prozen-identity-name-input" type="text" maxlength="48" placeholder="Set display name…" />
        `;
        input = this.identityRowEl.querySelector<HTMLInputElement>(".prozen-identity-name-input")!;
        input.addEventListener("input", () => {
          this.onUpdateDisplayName?.(input!.value);
        });
      }
      if (document.activeElement !== input) {
        input.value = id.name === "You" ? "" : id.name;
      }
      return;
    }

    let input = this.identityRowEl.querySelector<HTMLInputElement>(".prozen-identity-name-input");
    if (!input || this.identityRowEl.dataset.verifiedEmail) {
      delete this.identityRowEl.dataset.verifiedEmail;
      this.identityRowEl.innerHTML = `
        <label class="prozen-drawer-field-label prozen-identity-label" for="prozen-history-name-input">${dot}<span>Your name</span></label>
        <input id="prozen-history-name-input" class="prozen-checkpoint-input prozen-identity-name-input" type="text" maxlength="48" placeholder="Set your display name (e.g. Callum)…" />
      `;
      input = this.identityRowEl.querySelector<HTMLInputElement>(".prozen-identity-name-input")!;
      input.addEventListener("input", () => {
        this.onUpdateDisplayName?.(input!.value.trim());
      });
    }
    if (document.activeElement !== input) {
      input.value = id.name === "You" ? "" : id.name;
    }
  }

  public updateDisplayNameLabel(email: string, displayName: string | null): void {
    if (!this.history) return;
    const norm = email.trim().toLowerCase();
    if (!norm) return;
    const map = { ...(this.history.displayNames ?? {}) };
    const cleaned = displayName?.trim();
    if (cleaned) map[norm] = cleaned;
    else delete map[norm];
    this.history = { ...this.history, displayNames: map };
    this.renderHistoryView();
  }

  private formatAuthor(author: string): string {
    const norm = author.trim().toLowerCase();
    const label = this.history?.displayNames?.[norm];
    if (label && label.toLowerCase() !== norm) {
      return `${label} (${author})`;
    }
    return author;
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
          <div class="prozen-history-view-seg" role="tablist" aria-label="History view mode">
            <button type="button" class="prozen-view-tab active" data-view="timeline" role="tab" title="Active branch changes with nested branch forks">Branch</button>
            <button type="button" class="prozen-view-tab" data-view="graph" role="tab" title="Visual node-and-edge graph across all branches">Graph</button>
          </div>
          <button type="button" class="prozen-drawer-icon-btn prozen-history-refresh-btn" title="Refresh history">↻</button>
          <button type="button" class="prozen-drawer-icon-btn prozen-history-close-btn" title="Close">×</button>
        </div>
      </div>
      <div class="prozen-current-rev-band" style="display:none"></div>
      <div class="prozen-history-controls">
        <div class="prozen-history-identity-row" style="display:none"></div>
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
      </div>
    `;

    this.currentBandEl = el.querySelector<HTMLDivElement>(".prozen-current-rev-band")!;
    this.identityRowEl = el.querySelector<HTMLDivElement>(".prozen-history-identity-row")!;
    this.branchSelectEl = el.querySelector<HTMLSelectElement>(".prozen-branch-select")!;
    this.checkpointFormEl = el.querySelector<HTMLFormElement>(".prozen-checkpoint-form")!;
    this.checkpointInputEl = el.querySelector<HTMLInputElement>(".prozen-checkpoint-input")!;
    this.listEl = el.querySelector<HTMLDivElement>(".prozen-history-list")!;
    this.statusEl = el.querySelector<HTMLDivElement>(".prozen-drawer-status")!;

    el.addEventListener("click", (ev) => ev.stopPropagation());

    el.querySelector(".prozen-history-close-btn")!.addEventListener("click", () => this.close());
    el.querySelector(".prozen-history-refresh-btn")!.addEventListener("click", () => {
      void this.refresh();
    });

    el.querySelectorAll<HTMLButtonElement>(".prozen-view-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextMode: HistoryViewMode = btn.dataset.view === "graph" ? "graph" : "timeline";
        this.setViewMode(nextMode);
      });
    });

    this.branchSelectEl.addEventListener("change", () => {
      const next = this.branchSelectEl.value;
      if (next && next !== this.currentBranchId) {
        this.triggerBranchSwitch(next);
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
        this.renderHistoryView();
        const input = this.listEl.querySelector<HTMLInputElement>(".prozen-new-branch-input");
        input?.focus();
      }
    });
    return banner;
  }

  private createGraphTooltip(): HTMLDivElement {
    const tip = document.createElement("div");
    tip.className = "prozen-graph-tooltip";
    tip.style.display = "none";
    tip.setAttribute("role", "tooltip");
    return tip;
  }

  public isOpen(): boolean {
    return this.openState;
  }

  public getViewMode(): HistoryViewMode {
    return this.viewMode;
  }

  public setViewMode(mode: HistoryViewMode): void {
    this.viewMode = mode;
    try {
      sessionStorage.setItem(HISTORY_VIEW_MODE_KEY, mode);
    } catch {
      // Ignore storage errors
    }
    this.hideGraphTooltip();
    this.syncViewModeTabs();
    this.renderHistoryView();
  }

  private syncViewModeTabs(): void {
    this.drawerEl.querySelectorAll<HTMLButtonElement>(".prozen-view-tab").forEach((btn) => {
      const active = btn.dataset.view === this.viewMode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  public open(): void {
    this.openState = true;
    this.onOpen?.();
    this.drawerEl.classList.add("open");
    this.syncIdentityUI();
    void this.refresh();
  }

  public close(): void {
    this.openState = false;
    this.hideGraphTooltip();
    this.drawerEl.classList.remove("open");
  }

  public toggle(): void {
    if (this.openState) this.close();
    else this.open();
  }

  public updateCapabilities(capabilities: SessionCapabilities): void {
    this.capabilities = capabilities;
    this.syncCapabilityUI();
    if (this.selectedRevId) {
      this.renderHistoryView();
    }
  }

  public updateBranches(branches: RelayBranchInfo[], currentBranchId?: string): void {
    if (currentBranchId) this.currentBranchId = currentBranchId;
    this.renderBranchOptions(branches);
    if (this.openState) {
      void this.refresh();
    }
  }

  public updateActivePeers(peers: RelayBranchPeerPresence[]): void {
    this.activePeers = peers;
    if (this.history) {
      this.renderBranchOptions(this.history.branches);
      this.renderHistoryView();
    }
  }

  private getPeersForBranch(branchId: string): RelayBranchPeerPresence[] {
    return this.activePeers.filter((p) => p.branchId === branchId);
  }

  private triggerBranchSwitch(nextBranchId: string): void {
    try {
      if (this.openState) {
        sessionStorage.setItem(HISTORY_KEEP_OPEN_KEY, "1");
        sessionStorage.setItem(HISTORY_VIEW_MODE_KEY, this.viewMode);
      }
    } catch {
      // Ignore storage errors
    }
    this.onSwitchBranch(nextBranchId, { keepHistoryOpen: this.openState });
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
        // Live working copy changes continuously; never serve a stale cached diff after refresh
        this.detailCache.delete(WORKING_COPY_REV_ID);
        if (this.selectedRevId === WORKING_COPY_REV_ID) {
          if (!this.getActiveWorkingCopy()) {
            this.selectedRevId = null;
            this.selectedDetail = null;
            this.detailError = null;
          } else {
            this.selectedDetail = null;
          }
        }
        if (Array.isArray(this.history.activePeers)) {
          this.activePeers = this.history.activePeers;
        }
        this.setStatus(null);
        this.syncIdentityUI();
        this.renderBranchOptions(this.history.branches);
        this.renderCurrentRevBand();
        this.renderHistoryView();
        if (this.selectedRevId === WORKING_COPY_REV_ID && this.getActiveWorkingCopy()) {
          void this.selectRevision(WORKING_COPY_REV_ID);
        }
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
      const peerCount = this.getPeersForBranch(b.id).length;
      const peerSuffix = peerCount > 0 ? ` · ${peerCount} active` : "";
      opt.textContent = `${b.name} (${b.id})${peerSuffix}`;
      opt.selected = b.id === this.currentBranchId;
      this.branchSelectEl.appendChild(opt);
    }
    const restrictedSingle = branches.length <= 1 && !this.capabilities.canBranch;
    this.branchSelectEl.disabled = restrictedSingle;
    this.branchSelectEl.title = restrictedSingle
      ? "Branch switching is limited to your permitted branch on this session"
      : "Switch active branch";
  }

  private getCurrentActiveRevisionId(): string | null {
    if (this.previewingDetail) return this.previewingDetail.revision.id;
    const active = this.history?.branches.find((b) => b.id === this.currentBranchId);
    return active?.headRevisionId ?? null;
  }

  private renderCurrentRevBand(): void {
    const active = this.history?.branches.find((b) => b.id === this.currentBranchId);
    const currentRevId = this.getCurrentActiveRevisionId();
    if (!currentRevId) {
      this.currentBandEl.style.display = "none";
      return;
    }

    const isPreview = Boolean(this.previewingDetail);
    this.currentBandEl.style.display = "";
    this.currentBandEl.classList.toggle("is-previewing", isPreview);
    this.currentBandEl.innerHTML = `
      <span class="prozen-current-band-dot"></span>
      <span class="prozen-current-band-label">${isPreview ? "Previewing" : "Current revision"}</span>
      <code class="prozen-current-band-rev">${escapeHtml(currentRevId)}</code>
      <span class="prozen-current-band-branch">${escapeHtml(active?.name ?? this.currentBranchId)}</span>
    `;
  }

  private getActiveWorkingCopy(): WorkingCopyDiffSummary | null {
    const wc = this.history?.workingCopy?.[this.currentBranchId];
    return wc && wc.stats.filesChanged > 0 ? wc : null;
  }

  private buildWorkingCopyRevisionSummary(wc: WorkingCopyDiffSummary): RelayRevisionSummary {
    return {
      id: WORKING_COPY_REV_ID,
      parentId: wc.parentId,
      branchId: wc.branchId,
      pass1VersionId: "",
      kind: "working",
      authors: wc.authors,
      message: "Working copy (uncommitted)",
      stats: wc.stats,
      restoredFrom: null,
      createdAt: new Date().toISOString(),
    };
  }

  private createWorkingCopyRowEl(wc: WorkingCopyDiffSummary): HTMLDivElement {
    const rev = this.buildWorkingCopyRevisionSummary(wc);
    const isSelected = this.selectedRevId === WORKING_COPY_REV_ID;

    const wrapper = document.createElement("div");
    wrapper.className = "prozen-rev-wrapper is-working-copy";
    wrapper.dataset.revId = WORKING_COPY_REV_ID;

    const item = document.createElement("div");
    item.className = "prozen-rev-item is-working-copy";
    item.setAttribute("role", "button");
    item.setAttribute("tabindex", "0");
    item.dataset.revId = WORKING_COPY_REV_ID;
    if (isSelected) item.classList.add("selected");

    const fileCount = wc.stats.filesChanged;
    const statsLabel = `+${wc.stats.linesAdded}/-${wc.stats.linesRemoved} · ${fileCount} file${fileCount === 1 ? "" : "s"}`;
    const authorLabel =
      wc.authors.length > 0
        ? wc.authors.map((a) => this.formatAuthor(a)).join(", ")
        : "uncommitted edits";
    const filesHint =
      wc.changedFiles.length > 0
        ? `<div class="prozen-working-files">${escapeHtml(wc.changedFiles.slice(0, 3).join(", "))}${
            wc.changedFiles.length > 3 ? ` (+${wc.changedFiles.length - 3} more)` : ""
          }</div>`
        : "";

    item.innerHTML = `
      <div class="prozen-rev-top">
        <span class="prozen-rev-chevron">${isSelected ? "▾" : "▸"}</span>
        <span class="prozen-rev-kind kind-working">uncommitted</span>
        <span class="prozen-working-badge">LIVE</span>
        <span class="prozen-rev-stats">${escapeHtml(statsLabel)}</span>
      </div>
      <div class="prozen-rev-msg">Working copy (uncommitted)</div>
      ${filesHint}
      <div class="prozen-rev-meta">
        <span class="prozen-rev-author">${escapeHtml(authorLabel)}</span>
        <span class="prozen-rev-time">unsaved checkpoint</span>
      </div>
    `;

    item.addEventListener("click", () => {
      void this.toggleRevision(WORKING_COPY_REV_ID);
    });
    item.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        void this.toggleRevision(WORKING_COPY_REV_ID);
      }
    });

    wrapper.appendChild(item);
    if (isSelected) {
      wrapper.appendChild(this.createInlineDetailEl(rev));
    }
    return wrapper;
  }

  private renderHistoryView(): void {
    this.renderCurrentRevBand();
    this.listEl.innerHTML = "";
    const activeWc = this.getActiveWorkingCopy();
    if (!this.history || (this.history.revisions.length === 0 && !activeWc)) {
      this.listEl.innerHTML = `<div class="prozen-drawer-empty">No revisions recorded yet.</div>`;
      return;
    }

    if (this.viewMode === "graph") {
      this.renderGitGraphView(this.history);
    } else {
      this.renderActiveBranchTimeline(this.history);
    }
  }

  private renderActiveBranchTimeline(history: RelayHistoryPayload): void {
    const timeline = buildActiveBranchTimeline(history, this.currentBranchId);
    const currentRevId = this.getCurrentActiveRevisionId();
    const activeWc = this.getActiveWorkingCopy();
    if (activeWc) {
      this.listEl.appendChild(this.createWorkingCopyRowEl(activeWc));
    }

    for (const row of timeline.rows) {
      const { rev, nestedBranches } = row;
      const isCurrent = rev.id === currentRevId;
      const isSelected = rev.id === this.selectedRevId;

      const wrapper = document.createElement("div");
      wrapper.className = "prozen-rev-wrapper";
      wrapper.dataset.revId = rev.id;

      const item = document.createElement("div");
      item.className = "prozen-rev-item";
      item.setAttribute("role", "button");
      item.setAttribute("tabindex", "0");
      item.dataset.revId = rev.id;
      if (isCurrent) item.classList.add("is-current");
      if (isSelected) item.classList.add("selected");

      const authorLabel =
        rev.authors.length > 0 ? rev.authors.map((a) => this.formatAuthor(a)).join(", ") : "unknown";
      const statsLabel = `+${rev.stats.linesAdded}/-${rev.stats.linesRemoved}`;
      const currentBadge = isCurrent
        ? `<span class="prozen-current-badge">${this.previewingDetail ? "PREVIEWING" : "CURRENT"}</span>`
        : "";
      const msgHtml = rev.message
        ? `<div class="prozen-rev-msg">${escapeHtml(rev.message)}</div>`
        : "";
      const activeHeadPeersHtml = row.isCurrentHead
        ? renderPeerChipsHtml(this.getPeersForBranch(this.currentBranchId), false)
        : "";

      item.innerHTML = `
        <div class="prozen-rev-top">
          <span class="prozen-rev-chevron">${isSelected ? "▾" : "▸"}</span>
          <span class="prozen-rev-kind kind-${escapeHtml(rev.kind)}">${escapeHtml(rev.kind)}</span>
          <span class="prozen-rev-id">${escapeHtml(rev.id)}</span>
          ${currentBadge}
          <span class="prozen-rev-stats">${escapeHtml(statsLabel)}</span>
        </div>
        ${msgHtml}
        <div class="prozen-rev-meta">
          <span class="prozen-rev-author">${escapeHtml(authorLabel)}</span>
          <span class="prozen-rev-time" title="${escapeHtml(formatExactTime(rev.createdAt))}">${escapeHtml(formatRelativeTime(rev.createdAt))}</span>
        </div>
        ${activeHeadPeersHtml}
      `;

      // Nest alternative branch tags (depth 1) inside their originating revision node
      // with a clear branch/tree icon on the left; double-clicking switches to that branch's HEAD!
      if (nestedBranches.length > 0) {
        const forksRow = document.createElement("div");
        forksRow.className = "prozen-nested-forks";

        const treeIcon = document.createElement("span");
        treeIcon.className = "prozen-forks-tree-wrap";
        treeIcon.title = "Branches forked from this revision (double-click a branch to switch to its HEAD)";
        treeIcon.innerHTML = FORK_TREE_ICON_SVG;
        forksRow.appendChild(treeIcon);

        for (const fork of nestedBranches) {
          const pill = document.createElement("button");
          pill.type = "button";
          pill.className = "prozen-nested-branch-tag";
          pill.dataset.branchId = fork.branch.id;
          pill.style.setProperty("--prozen-branch-color", fork.color);
          const countTxt =
            fork.commitCount > 0 ? ` (${fork.commitCount})` : "";
          const forkPeers = this.getPeersForBranch(fork.branch.id);
          const peersCompact = renderPeerChipsHtml(forkPeers, true);
          pill.innerHTML = `${escapeHtml(fork.branch.name)}${escapeHtml(countTxt)}${peersCompact}`;
          const peerTip =
            forkPeers.length > 0
              ? `\nActive now: ${forkPeers.map(describePeerPresence).join("; ")}`
              : "";
          pill.title = `Double-click to switch to branch "${fork.branch.name}" at HEAD (${fork.branch.headRevisionId})${peerTip}`;

          pill.addEventListener("click", (ev) => {
            ev.stopPropagation();
          });
          pill.addEventListener("dblclick", (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            this.triggerBranchSwitch(fork.branch.id);
          });
          forksRow.appendChild(pill);
        }
        item.appendChild(forksRow);
      }

      item.addEventListener("click", () => {
        void this.toggleRevision(rev.id);
      });
      item.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          void this.toggleRevision(rev.id);
        }
      });

      wrapper.appendChild(item);

      // Render change details IMMEDIATELY underneath the clicked revision ID in a distinct color!
      if (isSelected) {
        wrapper.appendChild(this.createInlineDetailEl(rev));
      }

      this.listEl.appendChild(wrapper);
    }
  }

  private renderGitGraphView(history: RelayHistoryPayload): void {
    const layout = computeGitGraphLayout(history, this.currentBranchId);
    const currentRevId = this.getCurrentActiveRevisionId();

    // Branch legend bar across the top of the Graph view (double-click any branch pill to switch!)
    const legend = document.createElement("div");
    legend.className = "prozen-graph-legend";
    for (const b of layout.branches) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = `prozen-graph-branch-pill${b.isActive ? " active" : ""}`;
      chip.dataset.branchId = b.branch.id;
      chip.style.setProperty("--prozen-branch-color", b.color);
      const bPeers = this.getPeersForBranch(b.branch.id);
      chip.innerHTML = `${escapeHtml(b.branch.name)}${renderPeerChipsHtml(bPeers, true)}`;
      const peerNote =
        bPeers.length > 0 ? `\nActive now: ${bPeers.map(describePeerPresence).join("; ")}` : "";
      chip.title = b.isActive
        ? `Active branch: ${b.branch.name}${peerNote}`
        : `Double-click to switch to branch "${b.branch.name}" (HEAD: ${b.branch.headRevisionId})${peerNote}`;
      chip.addEventListener("click", (ev) => ev.stopPropagation());
      chip.addEventListener("dblclick", (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        if (!b.isActive) {
          this.triggerBranchSwitch(b.branch.id);
        }
      });
      legend.appendChild(chip);
    }
    this.listEl.appendChild(legend);

    const activeWc = this.getActiveWorkingCopy();
    if (activeWc) {
      this.listEl.appendChild(this.createWorkingCopyRowEl(activeWc));
    }

    const graphContainer = document.createElement("div");
    graphContainer.className = "prozen-graph-container";

    for (const row of layout.rows) {
      const rev = row.rev;
      const isCurrent = rev.id === currentRevId;
      const isSelected = rev.id === this.selectedRevId;

      const wrapper = document.createElement("div");
      wrapper.className = "prozen-rev-wrapper prozen-graph-wrapper";
      wrapper.dataset.revId = rev.id;

      const rowEl = document.createElement("div");
      rowEl.className = "prozen-graph-row";
      rowEl.setAttribute("role", "button");
      rowEl.setAttribute("tabindex", "0");
      rowEl.dataset.revId = rev.id;
      rowEl.dataset.lane = String(row.lane);
      if (isCurrent) rowEl.classList.add("is-current");
      if (isSelected) rowEl.classList.add("selected");

      const svgWrap = document.createElement("div");
      svgWrap.className = "prozen-graph-rail";
      svgWrap.innerHTML = renderGraphRowSvg(row, layout.laneCount, isCurrent);

      const info = document.createElement("div");
      info.className = "prozen-graph-info";

      const headTags = row.branchHeads
        .map(
          (bh) =>
            `<button type="button" class="prozen-graph-branch-pill inline${
              bh.isActive ? " active" : ""
            }" data-branch-id="${escapeHtml(bh.branch.id)}" style="--prozen-branch-color:${escapeHtml(
              bh.color,
            )}" title="${
              bh.isActive
                ? `Active branch (${escapeHtml(bh.branch.name)})`
                : `Double-click to switch to ${escapeHtml(bh.branch.name)}`
            }">${escapeHtml(bh.branch.name)}</button>`,
        )
        .join("");

      const currentBadge = isCurrent
        ? `<span class="prozen-current-badge">${this.previewingDetail ? "PREVIEWING" : "CURRENT"}</span>`
        : "";
      const summaryLine = rev.message
        ? `<span class="prozen-graph-msg">${escapeHtml(rev.message)}</span>`
        : `<span class="prozen-graph-msg muted">${escapeHtml(rev.kind)}</span>`;

      // Show collaborators currently editing/viewing on any branch whose HEAD is this node
      const nodePeers = row.branchHeads.flatMap((bh) => this.getPeersForBranch(bh.branch.id));
      const nodePeersHtml = renderPeerChipsHtml(nodePeers, false);

      info.innerHTML = `
        <div class="prozen-graph-top">
          ${headTags}
          <code class="prozen-rev-id">${escapeHtml(rev.id)}</code>
          ${currentBadge}
        </div>
        <div class="prozen-graph-bottom">
          ${summaryLine}
        </div>
        ${nodePeersHtml}
      `;

      // Bind double-click branch switch on inline branch head pills
      info.querySelectorAll<HTMLButtonElement>(".prozen-graph-branch-pill").forEach((pill) => {
        pill.addEventListener("click", (ev) => ev.stopPropagation());
        pill.addEventListener("dblclick", (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          const bId = pill.dataset.branchId;
          if (bId && bId !== this.currentBranchId) {
            this.triggerBranchSwitch(bId);
          }
        });
      });

      // Hover popup showing exact edit time, authors, and active collaborators!
      rowEl.addEventListener("mouseenter", () => {
        this.showGraphTooltip(rev, rowEl, nodePeers);
      });
      rowEl.addEventListener("mouseleave", () => {
        this.hideGraphTooltip();
      });

      rowEl.addEventListener("click", () => {
        this.hideGraphTooltip();
        void this.toggleRevision(rev.id);
      });
      rowEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          this.hideGraphTooltip();
          void this.toggleRevision(rev.id);
        }
      });

      rowEl.appendChild(svgWrap);
      rowEl.appendChild(info);
      wrapper.appendChild(rowEl);

      // Clicking a graph node opens the full change details directly underneath!
      if (isSelected) {
        wrapper.appendChild(this.createInlineDetailEl(rev));
      }

      graphContainer.appendChild(wrapper);
    }

    this.listEl.appendChild(graphContainer);
  }

  private showGraphTooltip(
    rev: RelayRevisionSummary,
    anchorEl: HTMLElement,
    livePeers: RelayBranchPeerPresence[] = [],
  ): void {
    const authors =
      rev.authors.length > 0 ? rev.authors.map((a) => this.formatAuthor(a)).join(", ") : "unknown";
    const exactTime = formatExactTime(rev.createdAt);
    const relTime = formatRelativeTime(rev.createdAt);
    const stats = `+${rev.stats.linesAdded}/-${rev.stats.linesRemoved}`;
    const liveHtml =
      livePeers.length > 0
        ? `<div class="prozen-tooltip-row prozen-tooltip-live"><strong>Active now:</strong> ${escapeHtml(
            livePeers.map(describePeerPresence).join(" · "),
          )}</div>`
        : "";

    this.tooltipEl.innerHTML = `
      <div class="prozen-tooltip-title">
        <code>${escapeHtml(rev.id)}</code>
        <span class="prozen-rev-kind kind-${escapeHtml(rev.kind)}">${escapeHtml(rev.kind)}</span>
        <span class="prozen-tooltip-stats">${escapeHtml(stats)}</span>
      </div>
      ${rev.message ? `<div class="prozen-tooltip-msg">${escapeHtml(rev.message)}</div>` : ""}
      <div class="prozen-tooltip-row"><strong>Edited:</strong> ${escapeHtml(exactTime)} (${escapeHtml(relTime)})</div>
      <div class="prozen-tooltip-row"><strong>Authors:</strong> ${escapeHtml(authors)}</div>
      ${liveHtml}
      <div class="prozen-tooltip-hint">Click node for full change details</div>
    `;
    this.tooltipEl.style.display = "";

    const rect = anchorEl.getBoundingClientRect();
    const tipWidth = 270;
    const left = Math.max(8, rect.left - tipWidth - 10);
    const top = Math.max(8, Math.min(window.innerHeight - 130, rect.top));
    this.tooltipEl.style.left = `${left}px`;
    this.tooltipEl.style.top = `${top}px`;
  }

  private hideGraphTooltip(): void {
    this.tooltipEl.style.display = "none";
  }

  private createInlineDetailEl(rev: RelayRevisionSummary): HTMLDivElement {
    const panel = document.createElement("div");
    panel.className = "prozen-inline-detail";
    panel.dataset.detailFor = rev.id;
    panel.addEventListener("click", (ev) => ev.stopPropagation());

    if (this.detailLoadingRevId === rev.id) {
      panel.innerHTML = `<div class="prozen-inline-detail-banner">Change Details</div><div class="prozen-drawer-empty">Loading change details…</div>`;
      return panel;
    }

    if (this.detailError && this.selectedRevId === rev.id && !this.selectedDetail) {
      panel.innerHTML = `<div class="prozen-inline-detail-banner">Change Details</div><div class="prozen-drawer-status error">${escapeHtml(
        this.detailError,
      )}</div>`;
      return panel;
    }

    const detail = this.selectedDetail?.revision.id === rev.id ? this.selectedDetail : null;
    if (!detail) {
      panel.innerHTML = `<div class="prozen-inline-detail-banner">Change Details</div><div class="prozen-drawer-empty">Loading change details…</div>`;
      return panel;
    }

    const isWorkingCopy = rev.id === WORKING_COPY_REV_ID;
    const isPreviewingThis = !isWorkingCopy && this.previewingDetail?.revision.id === rev.id;
    const authors =
      rev.authors.length > 0 ? rev.authors.map((a) => this.formatAuthor(a)).join(", ") : "unknown";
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

    const activeHeadId =
      this.history?.branches.find((b) => b.id === this.currentBranchId)?.headRevisionId ?? null;
    const isAlreadyHead = rev.id === activeHeadId;

    panel.innerHTML = `
      <div class="prozen-inline-detail-banner">
        <span>${isWorkingCopy ? "Uncommitted Diff" : "Change Details"} · <code>${escapeHtml(rev.id)}</code></span>
        <button type="button" class="prozen-drawer-icon-btn prozen-detail-close-btn" title="Collapse details">×</button>
      </div>
      <div class="prozen-inline-detail-meta">
        <span><strong>Authors:</strong> ${escapeHtml(authors)}</span>
        <span><strong>${isWorkingCopy ? "Base:" : "Edited:"}</strong> ${escapeHtml(isWorkingCopy ? (rev.parentId ?? "HEAD") : formatExactTime(rev.createdAt))}</span>
      </div>
      <div class="prozen-detail-actions">
        ${
          isWorkingCopy
            ? this.capabilities.canCheckpoint
              ? `<button type="button" class="prozen-primary-btn prozen-detail-save-checkpoint-btn" title="Save these uncommitted edits as a named checkpoint">Save checkpoint</button>`
              : ""
            : `${
                this.capabilities.canRollback && !isAlreadyHead
                  ? `<button type="button" class="prozen-primary-btn prozen-detail-restore-btn" title="Restore ${escapeHtml(this.currentBranchId)} directly to this version">Restore version</button>`
                  : ""
              }
              <button type="button" class="prozen-secondary-btn prozen-detail-preview-btn">
                ${isPreviewingThis ? "Exit preview" : "Preview version"}
              </button>`
        }
      </div>
      ${
        !isWorkingCopy && this.capabilities.canBranch
          ? `<form class="prozen-new-branch-form">
               <input type="text" class="prozen-new-branch-input" maxlength="40" placeholder="New branch from ${escapeHtml(rev.id)}…" />
               <button type="submit" class="prozen-secondary-btn">Branch</button>
             </form>`
          : ""
      }
      <div class="prozen-detail-diffs">
        ${diffSections || `<div class="prozen-diff-empty">${isWorkingCopy ? "No uncommitted prose changes." : "No prose diff from parent revision."}</div>`}
      </div>
    `;

    panel.querySelector(".prozen-detail-close-btn")!.addEventListener("click", () => {
      this.selectedRevId = null;
      this.selectedDetail = null;
      this.detailError = null;
      this.renderHistoryView();
    });

    panel.querySelector(".prozen-detail-save-checkpoint-btn")?.addEventListener("click", () => {
      void this.saveCheckpoint(this.checkpointInputEl.value.trim());
    });

    panel.querySelector(".prozen-detail-preview-btn")?.addEventListener("click", () => {
      if (this.previewingDetail?.revision.id === rev.id) {
        this.exitPreview();
      } else {
        this.enterPreview(detail);
      }
    });

    const restoreBtn = panel.querySelector<HTMLButtonElement>(".prozen-detail-restore-btn");
    restoreBtn?.addEventListener("click", () => {
      void this.rollbackTo(rev.id);
    });

    const branchForm = panel.querySelector<HTMLFormElement>(".prozen-new-branch-form");
    branchForm?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const input = branchForm.querySelector<HTMLInputElement>(".prozen-new-branch-input")!;
      const name = input.value.trim();
      if (!name) return;
      void this.createBranchFrom(rev.id, name);
    });

    return panel;
  }

  public async toggleRevision(revId: string): Promise<void> {
    if (this.selectedRevId === revId) {
      this.selectedRevId = null;
      this.selectedDetail = null;
      this.detailError = null;
      this.renderHistoryView();
      return;
    }
    await this.selectRevision(revId);
  }

  public async selectRevision(revId: string): Promise<void> {
    this.selectedRevId = revId;
    this.detailError = null;
    const isWorking = revId === WORKING_COPY_REV_ID;

    if (!isWorking) {
      const cached = this.detailCache.get(revId);
      if (cached) {
        this.selectedDetail = cached;
        this.detailLoadingRevId = null;
        this.renderHistoryView();
        return;
      }
    }

    this.selectedDetail = null;
    this.detailLoadingRevId = revId;
    this.renderHistoryView();

    try {
      const query = isWorking ? `?branch=${encodeURIComponent(this.currentBranchId)}` : "";
      const res = await this.fetchFn(
        this.apiUrl(`/__prozen/revisions/${encodeURIComponent(revId)}${query}`),
        { credentials: "same-origin" },
      );
      if (!res.ok) {
        throw new Error(`Failed to load revision (${res.status})`);
      }
      const detail = (await res.json()) as RelayRevisionDetail;
      if (!isWorking) {
        this.detailCache.set(revId, detail);
      }
      if (this.selectedRevId === revId) {
        this.selectedDetail = detail;
        this.detailLoadingRevId = null;
        this.renderHistoryView();
      }
    } catch (err) {
      if (this.selectedRevId === revId) {
        this.detailLoadingRevId = null;
        this.detailError = err instanceof Error ? err.message : String(err);
        this.renderHistoryView();
      }
    }
  }

  public enterPreview(detail: RelayRevisionDetail): void {
    this.previewingDetail = detail;
    const rev = detail.revision;
    const textEl = this.previewBannerEl.querySelector(".prozen-preview-banner-text")!;
    textEl.textContent = `Time-travel preview: ${rev.id} (${rev.kind}${rev.message ? ` — "${rev.message}"` : ""}) — read-only`;
    this.previewBannerEl.style.display = "";
    this.syncCapabilityUI();
    this.onPreviewSnapshot(detail);
    this.renderHistoryView();
  }

  public exitPreview(): void {
    if (!this.previewingDetail) return;
    this.previewingDetail = null;
    this.previewBannerEl.style.display = "none";
    this.onExitPreview();
    this.renderHistoryView();
  }

  public async saveCheckpoint(message?: string): Promise<void> {
    if (!this.capabilities.canCheckpoint) return;
    this.setStatus("Saving checkpoint…");
    try {
      const res = await this.fetchFn(this.apiUrl("/__prozen/checkpoints"), {
        method: "POST",
        credentials: "same-origin",
        headers: this.mutationHeaders(),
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
        headers: this.mutationHeaders(),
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
        headers: this.mutationHeaders(),
        body: JSON.stringify({ name, fromRevId }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Branch creation failed (${res.status})`);
      }
      const data = (await res.json()) as {
        branch: RelayBranchInfo;
        branches?: RelayBranchInfo[];
        branchId?: string;
      };
      this.setStatus(null);
      this.onToast?.(`Created branch "${data.branch.name}"`, "info");
      if (data.branchId && data.branchId === data.branch.id) {
        // Local VCS backend already checked out the new branch in place
        this.currentBranchId = data.branch.id;
        if (Array.isArray(data.branches)) {
          this.renderBranchOptions(data.branches);
          this.onBranchActivated?.(data.branch.id, data.branches);
        }
        await this.refresh();
      } else {
        this.triggerBranchSwitch(data.branch.id);
      }
    } catch (err) {
      this.setStatus(err instanceof Error ? err.message : String(err), true);
    }
  }

  public destroy(): void {
    this.drawerEl.remove();
    this.previewBannerEl.remove();
    this.tooltipEl.remove();
  }
}
