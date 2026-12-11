import {
  type RelayBranchInfo,
  type RelayBranchPeerPresence,
  type RelayHistoryPayload,
  type RelayRevisionDetail,
  type RelayRevisionSummary,
  type RevisionDiffStats,
  computeFileDiffStats,
  computeUnifiedDiff,
} from "@prozen/shared";
import type { FetchLike } from "./history-ui.ts";

export interface SandboxHistorySeedRevision {
  id: string;
  parentId: string | null;
  branchId: string;
  kind: RelayRevisionSummary["kind"];
  message: string;
  authors: string[];
  createdAt: string;
  files: Record<string, string>;
}

export interface SandboxHistorySeed {
  rootFile: string;
  initialBranchId?: string;
  branches: RelayBranchInfo[];
  revisions: SandboxHistorySeedRevision[];
}

export interface SandboxHistoryWireState {
  branches: RelayBranchInfo[];
  revisions: RelayRevisionSummary[];
  snapshots: Record<string, Record<string, string>>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function slugifyBranchName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `draft-${Date.now().toString(36).slice(-4)}`;
}

function computeFileDiffs(
  oldFiles: Record<string, string>,
  newFiles: Record<string, string>,
): {
  stats: RevisionDiffStats;
  diffs: RelayRevisionDetail["diffs"];
} {
  const allFiles = Array.from(new Set([...Object.keys(oldFiles), ...Object.keys(newFiles)])).sort();
  let filesChanged = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  const diffs: RelayRevisionDetail["diffs"] = [];

  for (const file of allFiles) {
    const oldText = oldFiles[file] ?? "";
    const newText = newFiles[file] ?? "";
    if (oldText === newText) continue;
    const st = computeFileDiffStats(oldText, newText);
    const unifiedDiff = computeUnifiedDiff(file, oldText, newText);
    filesChanged++;
    linesAdded += st.added;
    linesRemoved += st.removed;
    diffs.push({
      file,
      added: st.added,
      removed: st.removed,
      unifiedDiff,
    });
  }

  return {
    stats: { filesChanged, linesAdded, linesRemoved },
    diffs,
  };
}

/**
 * Pure in-browser History / Branching / Diff / Rollback store used by `ProzenClient.bootLocalSandbox`
 * so the public `/demo/` page can exercise `ProzenHistoryPanel` (Timeline, Git Graph, diffs,
 * checkpoints, snapshots, rollback, and branching) with zero server requests.
 */
export class SandboxHistoryStore {
  private readonly initialSeed: SandboxHistorySeed;
  private readonly rootFile: string;
  private readonly pass1VersionId = "p1_sandbox";
  private branchId: string;
  private branches: RelayBranchInfo[] = [];
  private revisions: RelayRevisionSummary[] = [];
  private snapshots = new Map<string, Record<string, string>>();
  private revCounter = 0;

  constructor(seed: SandboxHistorySeed) {
    this.initialSeed = seed;
    this.rootFile = seed.rootFile;
    this.branchId = seed.initialBranchId || "main";
    this.loadSeed(seed);
  }

  private loadSeed(seed: SandboxHistorySeed): void {
    this.branchId = seed.initialBranchId || "main";
    this.branches = seed.branches.map((b) => ({ ...b }));
    this.revisions = [];
    this.snapshots.clear();
    this.revCounter = seed.revisions.length;

    const byId = new Map<string, SandboxHistorySeedRevision>();
    for (const r of seed.revisions) {
      byId.set(r.id, r);
    }

    for (const r of seed.revisions) {
      const parentFiles = r.parentId ? (byId.get(r.parentId)?.files ?? {}) : {};
      const { stats } = computeFileDiffs(parentFiles, r.files);
      this.snapshots.set(r.id, { ...r.files });
      this.revisions.push({
        id: r.id,
        parentId: r.parentId,
        branchId: r.branchId,
        pass1VersionId: this.pass1VersionId,
        kind: r.kind,
        message: r.message,
        authors: [...r.authors],
        createdAt: r.createdAt,
        stats,
      });
    }
  }

  public reset(): Record<string, string> {
    this.loadSeed(this.initialSeed);
    return this.getBranchHeadFiles(this.branchId);
  }

  public getBranchId(): string {
    return this.branchId;
  }

  public getBranches(): RelayBranchInfo[] {
    return this.branches.map((b) => ({ ...b }));
  }

  public getBranchHeadFiles(branchId: string): Record<string, string> {
    const branch = this.branches.find((b) => b.id === branchId) ?? this.branches[0];
    if (!branch) return {};
    return { ...(this.snapshots.get(branch.headRevisionId) ?? {}) };
  }

  public setBranch(nextBranchId: string): Record<string, string> | null {
    const branch = this.branches.find((b) => b.id === nextBranchId);
    if (!branch) return null;
    this.branchId = branch.id;
    return this.getBranchHeadFiles(branch.id);
  }

  public exportWireState(): SandboxHistoryWireState {
    const snapshots: Record<string, Record<string, string>> = {};
    for (const [id, files] of this.snapshots.entries()) {
      snapshots[id] = { ...files };
    }
    return {
      branches: this.branches.map((b) => ({ ...b })),
      revisions: this.revisions.map((r) => ({ ...r, authors: [...r.authors], stats: { ...r.stats } })),
      snapshots,
    };
  }

  public mergeRemoteWireState(state: SandboxHistoryWireState): void {
    const existingRevIds = new Set(this.revisions.map((r) => r.id));
    for (const rev of state.revisions) {
      if (!existingRevIds.has(rev.id)) {
        this.revisions.push({ ...rev, authors: [...rev.authors], stats: { ...rev.stats } });
        existingRevIds.add(rev.id);
      }
      if (state.snapshots[rev.id] && !this.snapshots.has(rev.id)) {
        this.snapshots.set(rev.id, { ...state.snapshots[rev.id] });
      }
    }
    const revTime = new Map(this.revisions.map((r) => [r.id, r.createdAt]));
    for (const remoteBranch of state.branches) {
      const local = this.branches.find((b) => b.id === remoteBranch.id);
      if (!local) {
        this.branches.push({ ...remoteBranch });
      } else {
        const remoteT = revTime.get(remoteBranch.headRevisionId) ?? "";
        const localT = revTime.get(local.headRevisionId) ?? "";
        if (remoteT >= localT) {
          local.headRevisionId = remoteBranch.headRevisionId;
        }
      }
    }
    this.revCounter = Math.max(this.revCounter, this.revisions.length);
  }

  public createFetch(hooks: {
    getCurrentFiles: () => Record<string, string>;
    applyFiles: (files: Record<string, string>) => void;
    getActivePeers: () => RelayBranchPeerPresence[];
    onMutated?: () => void;
  }): FetchLike {
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const pathname = new URL(urlStr, "http://sandbox.local").pathname;
      const method = (init?.method || "GET").toUpperCase();

      // GET /__prozen/history
      if (method === "GET" && pathname.endsWith("/__prozen/history")) {
        const payload: RelayHistoryPayload = {
          sessionId: "sandbox-demo",
          rootFile: this.rootFile,
          branches: this.getBranches(),
          revisions: [...this.revisions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
          activePeers: hooks.getActivePeers(),
        };
        return jsonResponse(payload);
      }

      // GET /__prozen/revisions/:revId
      const revMatch = pathname.match(/\/__prozen\/revisions\/([^/]+)$/);
      if (method === "GET" && revMatch) {
        const revId = decodeURIComponent(revMatch[1]!);
        const rev = this.revisions.find((r) => r.id === revId);
        const files = this.snapshots.get(revId);
        if (!rev || !files) {
          return jsonResponse({ error: `Revision "${revId}" not found` }, 404);
        }
        const baseFiles = rev.parentId ? (this.snapshots.get(rev.parentId) ?? {}) : {};
        const { diffs } = computeFileDiffs(baseFiles, files);
        const detail: RelayRevisionDetail = {
          revision: rev,
          files: { ...files },
          diffs,
        };
        return jsonResponse(detail);
      }

      // POST /__prozen/checkpoints
      if (method === "POST" && pathname.endsWith("/__prozen/checkpoints")) {
        const body = (await parseJsonBody(init?.body)) as {
          message?: string;
          author?: string | { name?: string };
        };
        const branch = this.branches.find((b) => b.id === this.branchId);
        if (!branch) {
          return jsonResponse({ error: "Active branch not found" }, 404);
        }
        const currentFiles = hooks.getCurrentFiles();
        const parentFiles = this.snapshots.get(branch.headRevisionId) ?? {};
        const { stats } = computeFileDiffs(parentFiles, currentFiles);
        const now = new Date().toISOString();
        const id = `rev_${++this.revCounter}_${Math.random().toString(36).slice(2, 6)}`;
        const authorName =
          typeof body.author === "string"
            ? body.author
            : body.author?.name || "You";
        const rev: RelayRevisionSummary = {
          id,
          parentId: branch.headRevisionId,
          branchId: branch.id,
          pass1VersionId: this.pass1VersionId,
          kind: "named",
          message: body.message?.trim() || "Saved checkpoint",
          authors: [authorName],
          createdAt: now,
          stats,
        };
        this.snapshots.set(id, { ...currentFiles });
        this.revisions.push(rev);
        branch.headRevisionId = id;
        hooks.onMutated?.();
        return jsonResponse({ ok: true, revision: rev });
      }

      // POST /__prozen/rollback
      if (method === "POST" && pathname.endsWith("/__prozen/rollback")) {
        const body = (await parseJsonBody(init?.body)) as {
          targetRevisionId?: string;
          message?: string;
          author?: string | { name?: string };
        };
        const targetId = body.targetRevisionId?.trim();
        const targetFiles = targetId ? this.snapshots.get(targetId) : undefined;
        const branch = this.branches.find((b) => b.id === this.branchId);
        if (!targetId || !targetFiles || !branch) {
          return jsonResponse({ error: "Target revision not found" }, 404);
        }
        const prevFiles = hooks.getCurrentFiles();
        const { stats } = computeFileDiffs(prevFiles, targetFiles);
        const now = new Date().toISOString();
        const id = `rev_${++this.revCounter}_${Math.random().toString(36).slice(2, 6)}`;
        const authorName =
          typeof body.author === "string"
            ? body.author
            : body.author?.name || "You";
        const rev: RelayRevisionSummary = {
          id,
          parentId: branch.headRevisionId,
          branchId: branch.id,
          pass1VersionId: this.pass1VersionId,
          kind: "rollback",
          message: body.message?.trim() || `Rollback to ${targetId}`,
          authors: [authorName],
          restoredFrom: targetId,
          createdAt: now,
          stats,
        };
        this.snapshots.set(id, { ...targetFiles });
        this.revisions.push(rev);
        branch.headRevisionId = id;
        hooks.applyFiles({ ...targetFiles });
        hooks.onMutated?.();
        return jsonResponse({ ok: true, revision: rev });
      }

      // POST /__prozen/branches
      if (method === "POST" && pathname.endsWith("/__prozen/branches")) {
        const body = (await parseJsonBody(init?.body)) as {
          name?: string;
          baseRevisionId?: string;
          author?: string | { name?: string };
        };
        const activeBranch = this.branches.find((b) => b.id === this.branchId);
        const baseRevId = body.baseRevisionId?.trim() || activeBranch?.headRevisionId;
        if (!baseRevId || !this.snapshots.has(baseRevId)) {
          return jsonResponse({ error: "Base revision not found" }, 404);
        }
        const slug = slugifyBranchName(body.name || "draft");
        if (this.branches.some((b) => b.id === slug)) {
          return jsonResponse({ error: `Branch "${slug}" already exists` }, 409);
        }
        const now = new Date().toISOString();
        const authorName =
          typeof body.author === "string"
            ? body.author
            : body.author?.name || "You";
        const branch: RelayBranchInfo = {
          id: slug,
          name: body.name?.trim() || slug,
          headRevisionId: baseRevId,
          baseRevisionId: baseRevId,
          pass1VersionId: this.pass1VersionId,
          createdAt: now,
          createdBy: authorName,
          status: "active",
        };
        this.branches.push(branch);
        hooks.onMutated?.();
        return jsonResponse({ ok: true, branch });
      }

      return jsonResponse({ error: `Unhandled sandbox route: ${method} ${pathname}` }, 404);
    };
  }
}

async function parseJsonBody(body: BodyInit | null | undefined): Promise<unknown> {
  if (!body) return {};
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return {};
    }
  }
  return {};
}
