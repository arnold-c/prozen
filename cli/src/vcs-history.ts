import { existsSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import {
  type RelayBranchInfo,
  type RelayHistoryPayload,
  type RelayRevisionDetail,
  type RelayRevisionSummary,
  type RevisionDiffStats,
  type RevisionKind,
  type WorkingCopyDiffSummary,
  computeFileDiffStats,
  computeUnifiedDiff,
  normalizeLineEndings,
} from "@prozen/shared";

export type LocalVcsKind = "jj" | "git";

export interface DetectedLocalVcs {
  kind: LocalVcsKind;
  repoRoot: string;
}

export interface WatchedFileRef {
  relFile: string;
  absPath: string;
}

export interface LocalVcsHistoryStoreOptions {
  vcs: LocalVcsKind;
  repoRoot: string;
  baseDir: string;
  rootFile: string;
  getWatchedFiles: () => WatchedFileRef[];
  getLiveFiles: () => Record<string, string>;
}

export interface LocalHistorySnapshot {
  activeBranchId: string;
  payload: RelayHistoryPayload;
}

interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCmd(
  cmd: string[],
  cwd: string,
  extraEnv?: Record<string, string>,
): SpawnResult {
  const proc = Bun.spawnSync(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function runCmdOrThrow(
  cmd: string[],
  cwd: string,
  label: string,
  extraEnv?: Record<string, string>,
): string {
  const res = runCmd(cmd, cwd, extraEnv);
  if (res.exitCode !== 0) {
    throw new Error(
      `${label} failed (${cmd.join(" ")}): ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`,
    );
  }
  return res.stdout.trim();
}

/**
 * Detect whether `dir` resides inside a Jujutsu (`jj`) or Git (`git`) repository.
 * Prefers `jj` when colocated with `.git`.
 */
export function detectLocalVcs(dir: string): DetectedLocalVcs | null {
  try {
    const jj = runCmd(["jj", "--no-pager", "root"], dir);
    if (jj.exitCode === 0 && jj.stdout.trim()) {
      return { kind: "jj", repoRoot: resolve(jj.stdout.trim()) };
    }
  } catch {
    // jj not installed
  }
  try {
    const git = runCmd(["git", "rev-parse", "--show-toplevel"], dir);
    if (git.exitCode === 0 && git.stdout.trim()) {
      return { kind: "git", repoRoot: resolve(git.stdout.trim()) };
    }
  } catch {
    // git not installed
  }
  return null;
}

function sanitizeLocalBranchName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\s~^:?*\[\\@{}\x00-\x1f\x7f]+/g, "-")
    .replace(/\.\.+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^[/. -]+|[/. -]+$/g, "")
    .replace(/-+/g, "-")
    .slice(0, 64);
  if (!cleaned) {
    throw new Error(`Invalid branch name: "${raw}"`);
  }
  return cleaned;
}

function isInsideDir(root: string, target: string): boolean {
  const r = resolve(root);
  const t = resolve(target);
  return t === r || t.startsWith(r + sep);
}

function toPosixRepoRel(repoRoot: string, absPath: string): string | null {
  if (!isInsideDir(repoRoot, absPath)) return null;
  const rel = relative(resolve(repoRoot), resolve(absPath)).replace(/\\/g, "/");
  if (!rel || rel.startsWith("../") || rel === "..") return null;
  return rel;
}

function shortRevId(fullId: string): string {
  return fullId.length > 12 ? fullId.slice(0, 12) : fullId;
}

function classifyCommitKind(message: string, isRoot: boolean): RevisionKind {
  if (isRoot) return "publish";
  if (/^restored\b|^rollback\b|^revert\b/i.test(message.trim())) return "rollback";
  return "named";
}

function formatAuthorLabel(name?: string, email?: string): string {
  const cleanEmail = email?.trim();
  const cleanName = name?.trim();
  if (cleanName && cleanEmail) return `${cleanName} <${cleanEmail}>`;
  return cleanEmail || cleanName || "local";
}

function computeWatchedDiffs(
  baseFiles: Record<string, string>,
  nextFiles: Record<string, string>,
): {
  stats: RevisionDiffStats;
  changedFiles: string[];
  diffs: RelayRevisionDetail["diffs"];
} {
  const allFiles = Array.from(
    new Set([...Object.keys(baseFiles), ...Object.keys(nextFiles)]),
  ).sort();
  let filesChanged = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  const changedFiles: string[] = [];
  const diffs: RelayRevisionDetail["diffs"] = [];

  for (const file of allFiles) {
    const oldText = normalizeLineEndings(baseFiles[file] ?? "");
    const newText = normalizeLineEndings(nextFiles[file] ?? "");
    if (oldText === newText) continue;
    const st = computeFileDiffStats(oldText, newText);
    if (!st.changed) continue;
    filesChanged++;
    linesAdded += st.added;
    linesRemoved += st.removed;
    changedFiles.push(file);
    diffs.push({
      file,
      added: st.added,
      removed: st.removed,
      unifiedDiff: computeUnifiedDiff(oldText, newText, file),
    });
  }

  return {
    stats: { filesChanged, linesAdded, linesRemoved },
    changedFiles,
    diffs,
  };
}

function getGitIdentityFlags(cwd: string): string[] {
  const hasName = runCmd(["git", "config", "user.name"], cwd).exitCode === 0;
  const hasEmail = runCmd(["git", "config", "user.email"], cwd).exitCode === 0;
  return hasName && hasEmail
    ? []
    : ["-c", "user.name=Prozen", "-c", "user.email=prozen@local"];
}

interface JjJsonCommit {
  commit_id: string;
  parents: string[];
  change_id: string;
  description: string;
  author?: { name?: string; email?: string; timestamp?: string };
  committer?: { name?: string; email?: string; timestamp?: string };
}

/**
 * Local VCS-backed History & Branching store implementing the exact same wire contracts
 * (`RelayHistoryPayload`, `RelayRevisionDetail`, `RelayBranchInfo`, `RelayRevisionSummary`)
 * used by `ProzenHistoryPanel`, backed directly by local `jj` or `git`.
 *
 * Safety invariant: checkpoints and rollbacks ONLY ever stage/commit/restore the session's
 * watched `.qmd` files — never touching or clobbering unrelated user files in the repo.
 */
export class LocalVcsHistoryStore {
  public readonly vcs: LocalVcsKind;
  public readonly repoRoot: string;
  private readonly baseDir: string;
  private readonly rootFile: string;
  private readonly getWatchedFilesFn: () => WatchedFileRef[];
  private readonly getLiveFilesFn: () => Record<string, string>;

  constructor(options: LocalVcsHistoryStoreOptions) {
    this.vcs = options.vcs;
    this.repoRoot = resolve(options.repoRoot);
    this.baseDir = resolve(options.baseDir);
    this.rootFile = options.rootFile;
    this.getWatchedFilesFn = options.getWatchedFiles;
    this.getLiveFilesFn = options.getLiveFiles;
  }

  private getScopedWatchedFiles(): Array<{ relFile: string; absPath: string; repoRel: string }> {
    const out: Array<{ relFile: string; absPath: string; repoRel: string }> = [];
    const seen = new Set<string>();
    for (const ref of this.getWatchedFilesFn()) {
      const repoRel = toPosixRepoRel(this.repoRoot, ref.absPath);
      if (!repoRel || seen.has(ref.relFile)) continue;
      seen.add(ref.relFile);
      out.push({ relFile: ref.relFile, absPath: resolve(ref.absPath), repoRel });
    }
    return out;
  }

  private getCurrentLiveWatchedFiles(): Record<string, string> {
    const live = this.getLiveFilesFn();
    const out: Record<string, string> = {};
    for (const f of this.getScopedWatchedFiles()) {
      if (f.relFile in live) {
        out[f.relFile] = normalizeLineEndings(live[f.relFile]!);
      } else if (existsSync(f.absPath)) {
        try {
          out[f.relFile] = normalizeLineEndings(readFileSync(f.absPath, "utf8"));
        } catch {
          out[f.relFile] = "";
        }
      } else {
        out[f.relFile] = "";
      }
    }
    return out;
  }

  private readWatchedFilesAtRev(revSpec: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const f of this.getScopedWatchedFiles()) {
      if (this.vcs === "jj") {
        const res = runCmd(["jj", "--no-pager", "file", "show", "-r", revSpec, f.repoRel], this.repoRoot);
        out[f.relFile] = res.exitCode === 0 ? normalizeLineEndings(res.stdout) : "";
      } else {
        const res = runCmd(["git", "show", `${revSpec}:${f.repoRel}`], this.repoRoot);
        out[f.relFile] = res.exitCode === 0 ? normalizeLineEndings(res.stdout) : "";
      }
    }
    return out;
  }

  public getSnapshot(): LocalHistorySnapshot {
    return this.vcs === "jj" ? this.getJjSnapshot() : this.getGitSnapshot();
  }

  public getHistory(): RelayHistoryPayload {
    return this.getSnapshot().payload;
  }

  public getActiveBranchId(): string {
    return this.getSnapshot().activeBranchId;
  }

  public getRevisionDetail(revId: string, compareWithRevId?: string): RelayRevisionDetail | null {
    const snap = this.getSnapshot();
    if (revId === "@working") {
      const activeBranch =
        snap.payload.branches.find((b) => b.id === snap.activeBranchId) ??
        snap.payload.branches[0];
      const headRevId = activeBranch?.headRevisionId ?? "";
      const baseFiles = headRevId ? this.readWatchedFilesAtRev(headRevId) : {};
      const liveFiles = this.getCurrentLiveWatchedFiles();
      const { stats, diffs } = computeWatchedDiffs(baseFiles, liveFiles);
      return {
        revision: {
          id: "@working",
          parentId: headRevId || null,
          branchId: snap.activeBranchId,
          pass1VersionId: "local",
          kind: "working",
          authors: [],
          message: "Working copy (uncommitted)",
          stats,
          restoredFrom: null,
          createdAt: new Date().toISOString(),
        },
        files: liveFiles,
        diffs,
      };
    }

    const revSummary = snap.payload.revisions.find(
      (r) => r.id === revId || r.id.startsWith(revId) || revId.startsWith(r.id),
    );
    if (!revSummary) return null;

    const files = this.readWatchedFilesAtRev(revSummary.id);
    const compareId = compareWithRevId ?? revSummary.parentId;
    const baseFiles = compareId ? this.readWatchedFilesAtRev(compareId) : {};
    const { diffs } = computeWatchedDiffs(baseFiles, files);

    return {
      revision: revSummary,
      files,
      diffs,
    };
  }

  public createCheckpoint(options: {
    message?: string;
    author?: string;
  }): { revision: RelayRevisionSummary | null; branches: RelayBranchInfo[]; branchId: string } {
    return this.vcs === "jj"
      ? this.createJjCheckpoint(options)
      : this.createGitCheckpoint(options);
  }

  public rollback(options: {
    targetRevId: string;
    message?: string;
  }): { revision: RelayRevisionSummary; branches: RelayBranchInfo[]; branchId: string } {
    return this.vcs === "jj" ? this.rollbackJj(options) : this.rollbackGit(options);
  }

  public createBranch(options: {
    name: string;
    fromRevId?: string;
  }): {
    branch: RelayBranchInfo;
    revision: RelayRevisionSummary | null;
    branches: RelayBranchInfo[];
    branchId: string;
  } {
    const branchName = sanitizeLocalBranchName(options.name);
    return this.vcs === "jj"
      ? this.createJjBranch(branchName, options.fromRevId)
      : this.createGitBranch(branchName, options.fromRevId);
  }

  public switchBranch(branchId: string): {
    branchId: string;
    branches: RelayBranchInfo[];
  } {
    return this.vcs === "jj" ? this.switchJjBranch(branchId) : this.switchGitBranch(branchId);
  }

  // --- Jujutsu (`jj`) Implementation ---

  private getJjBookmarks(): Array<{ name: string; commitId: string; changeId: string }> {
    const res = runCmd(
      [
        "jj",
        "--no-pager",
        "bookmark",
        "list",
        "-T",
        'if(!remote && present, name ++ "\\t" ++ normal_target.commit_id() ++ "\\t" ++ normal_target.change_id() ++ "\\n")',
      ],
      this.repoRoot,
    );
    if (res.exitCode !== 0) return [];
    const out: Array<{ name: string; commitId: string; changeId: string }> = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split("\t");
      if (parts.length >= 2 && parts[0] && parts[1]) {
        out.push({
          name: parts[0],
          commitId: parts[1],
          changeId: parts[2] ?? "",
        });
      }
    }
    return out;
  }

  private getJjWorkingCopyCommit(): {
    commitId: string;
    parentCommitId: string | null;
    description: string;
  } {
    const res = runCmd(
      ["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", 'json(self) ++ "\\n"'],
      this.repoRoot,
    );
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      return { commitId: "", parentCommitId: null, description: "" };
    }
    try {
      const parsed = JSON.parse(res.stdout.trim().split(/\r?\n/)[0]!) as JjJsonCommit;
      const rawParent = parsed.parents?.[0] ?? null;
      const parentCommitId =
        rawParent && !/^0+$/.test(rawParent) ? rawParent : null;
      return {
        commitId: parsed.commit_id,
        parentCommitId,
        description: parsed.description ?? "",
      };
    } catch {
      return { commitId: "", parentCommitId: null, description: "" };
    }
  }

  private getJjSnapshot(): LocalHistorySnapshot {
    const wc = this.getJjWorkingCopyCommit();
    const bookmarks = this.getJjBookmarks();

    // Fetch up to 50 ancestors of @ plus bookmark tips (excluding jj's synthetic root() commit)
    const logRes = runCmd(
      [
        "jj",
        "--no-pager",
        "log",
        "-r",
        "(ancestors(@, 50) | ancestors(bookmarks(), 10)) ~ root()",
        "--no-graph",
        "-T",
        'json(self) ++ "\\t" ++ diff.stat().total_added() ++ "\\t" ++ diff.stat().total_removed() ++ "\\t" ++ diff.files().len() ++ "\\n"',
      ],
      this.repoRoot,
    );

    const rawCommits: Array<{
      commit: JjJsonCommit;
      stats: RevisionDiffStats;
    }> = [];
    if (logRes.exitCode === 0) {
      for (const line of logRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const tab1 = line.lastIndexOf("\t");
        if (tab1 === -1) continue;
        const tab2 = line.lastIndexOf("\t", tab1 - 1);
        if (tab2 === -1) continue;
        const tab3 = line.lastIndexOf("\t", tab2 - 1);
        if (tab3 === -1) continue;
        const jsonPart = line.slice(0, tab3);
        const added = Number(line.slice(tab3 + 1, tab2)) || 0;
        const removed = Number(line.slice(tab2 + 1, tab1)) || 0;
        const filesChanged = Number(line.slice(tab1 + 1)) || 0;
        try {
          const commit = JSON.parse(jsonPart) as JjJsonCommit;
          rawCommits.push({ commit, stats: { filesChanged, linesAdded: added, linesRemoved: removed } });
        } catch {
          // Ignore unparseable line
        }
      }
    }

    // Determine whether @ is an undescribed working copy on top of @-
    const wcHasDesc = wc.description.trim().length > 0;
    const hideWcFromCommitted = !wcHasDesc && wc.parentCommitId !== null;
    const activeHeadFullId = hideWcFromCommitted ? wc.parentCommitId! : wc.commitId;

    // Identify active branch (prefer bookmark matching activeHeadFullId, then @)
    const matchingBookmark =
      bookmarks.find((b) => b.commitId === activeHeadFullId) ??
      bookmarks.find((b) => b.commitId === wc.commitId);

    const committedRaw = rawCommits.filter(
      (entry) => !(hideWcFromCommitted && entry.commit.commit_id === wc.commitId),
    );
    const commitByFullId = new Map(committedRaw.map((e) => [e.commit.commit_id, e]));

    // Build branches list from local bookmarks (plus synthetic active branch if @/@- has no bookmark)
    const branches: RelayBranchInfo[] = [];
    const seenBranchIds = new Set<string>();
    for (const bm of bookmarks) {
      const target = commitByFullId.get(bm.commitId);
      const shortHead = shortRevId(bm.commitId);
      branches.push({
        id: bm.name,
        name: bm.name,
        baseRevisionId: shortHead,
        headRevisionId: shortHead,
        pass1VersionId: "local",
        createdBy: formatAuthorLabel(target?.commit.author?.name, target?.commit.author?.email),
        createdAt: target?.commit.author?.timestamp || new Date().toISOString(),
        status: "active",
      });
      seenBranchIds.add(bm.name);
    }

    let activeBranchId = matchingBookmark?.name ?? "";
    if (!activeBranchId) {
      activeBranchId = seenBranchIds.has("working") ? "@working-branch" : "working";
      const headCommit = commitByFullId.get(activeHeadFullId);
      const shortHead = activeHeadFullId ? shortRevId(activeHeadFullId) : "";
      if (shortHead) {
        branches.unshift({
          id: activeBranchId,
          name: "working (@)",
          baseRevisionId: shortHead,
          headRevisionId: shortHead,
          pass1VersionId: "local",
          createdBy: formatAuthorLabel(
            headCommit?.commit.author?.name,
            headCommit?.commit.author?.email,
          ),
          createdAt: headCommit?.commit.author?.timestamp || new Date().toISOString(),
          status: "active",
        });
      }
    }

    // Assign branch ownership to commits so timeline & graph lanes map cleanly
    const branchIdByFullId = new Map<string, string>();
    const fullIdByShort = new Map<string, string>();
    for (const e of committedRaw) {
      fullIdByShort.set(shortRevId(e.commit.commit_id), e.commit.commit_id);
    }
    const orderedForOwnership = [...branches].sort((a, b) => {
      if (a.id === activeBranchId) return -1;
      if (b.id === activeBranchId) return 1;
      if (a.id === "main") return -1;
      if (b.id === "main") return 1;
      return a.name.localeCompare(b.name);
    });
    for (const br of orderedForOwnership) {
      let curFull: string | undefined = fullIdByShort.get(br.headRevisionId);
      const visited = new Set<string>();
      while (curFull && !visited.has(curFull)) {
        visited.add(curFull);
        if (!branchIdByFullId.has(curFull)) {
          branchIdByFullId.set(curFull, br.id);
        }
        const entry = commitByFullId.get(curFull);
        const parentFull = entry?.commit.parents?.[0];
        curFull = parentFull && commitByFullId.has(parentFull) ? parentFull : undefined;
      }
    }

    const revisions: RelayRevisionSummary[] = committedRaw.map(({ commit, stats }) => {
      const parentFull = commit.parents?.[0];
      const validParent =
        parentFull && !/^0+$/.test(parentFull) && commitByFullId.has(parentFull)
          ? shortRevId(parentFull)
          : null;
      const firstLine = (commit.description || "").split(/\r?\n/)[0]?.trim() || "(no description)";
      const isRoot = !parentFull || /^0+$/.test(parentFull);
      return {
        id: shortRevId(commit.commit_id),
        parentId: validParent,
        branchId: branchIdByFullId.get(commit.commit_id) ?? activeBranchId,
        pass1VersionId: "local",
        kind: classifyCommitKind(firstLine, isRoot),
        authors: [formatAuthorLabel(commit.author?.name, commit.author?.email)],
        message: firstLine,
        stats,
        restoredFrom: null,
        createdAt: commit.author?.timestamp || new Date().toISOString(),
      };
    });

    // Compute live working copy summary against activeHeadFullId
    const workingCopy: Record<string, WorkingCopyDiffSummary> = {};
    if (activeBranchId && activeHeadFullId) {
      const baseFiles = this.readWatchedFilesAtRev(activeHeadFullId);
      const liveFiles = this.getCurrentLiveWatchedFiles();
      const { stats, changedFiles } = computeWatchedDiffs(baseFiles, liveFiles);
      if (stats.filesChanged > 0) {
        workingCopy[activeBranchId] = {
          branchId: activeBranchId,
          parentId: shortRevId(activeHeadFullId),
          stats,
          changedFiles,
          authors: [],
        };
      }
    }

    return {
      activeBranchId: activeBranchId || "working",
      payload: {
        sessionId: "local-jj",
        rootFile: this.rootFile,
        branches,
        revisions,
        ...(Object.keys(workingCopy).length > 0 ? { workingCopy } : {}),
      },
    };
  }

  private createJjCheckpoint(options: {
    message?: string;
    author?: string;
  }): { revision: RelayRevisionSummary | null; branches: RelayBranchInfo[]; branchId: string } {
    const wcBefore = this.getJjWorkingCopyCommit();
    const bookmarksBefore = this.getJjBookmarks();
    const activeBookmarkOnParent = wcBefore.parentCommitId
      ? bookmarksBefore.find((b) => b.commitId === wcBefore.parentCommitId)
      : undefined;
    const activeBookmarkOnWc = bookmarksBefore.find((b) => b.commitId === wcBefore.commitId);

    const finalMsg = options.message?.trim() || "Saved checkpoint";

    // Never clobber an already-described jj revision; start a new change if @ already has a description
    if (wcBefore.description.trim().length > 0) {
      runCmdOrThrow(
        ["jj", "--no-pager", "new", "-m", finalMsg],
        this.repoRoot,
        "Creating jj checkpoint",
      );
    } else {
      runCmdOrThrow(
        ["jj", "--no-pager", "describe", "-m", finalMsg],
        this.repoRoot,
        "Describing jj checkpoint",
      );
    }

    const describedId = runCmdOrThrow(
      ["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id"],
      this.repoRoot,
      "Reading described jj commit ID",
    );

    const bookmarkToAdvance = activeBookmarkOnParent ?? activeBookmarkOnWc;
    if (bookmarkToAdvance) {
      runCmdOrThrow(
        ["jj", "--no-pager", "bookmark", "set", bookmarkToAdvance.name, "-r", "@"],
        this.repoRoot,
        `Advancing jj bookmark "${bookmarkToAdvance.name}"`,
      );
    }

    // Leave a clean empty working copy on top of the described checkpoint
    runCmdOrThrow(["jj", "--no-pager", "new"], this.repoRoot, "Creating clean jj working copy");

    const snap = this.getJjSnapshot();
    const shortId = shortRevId(describedId);
    const rev = snap.payload.revisions.find((r) => r.id === shortId) ?? null;
    return {
      revision: rev,
      branches: snap.payload.branches,
      branchId: snap.activeBranchId,
    };
  }

  private rollbackJj(options: {
    targetRevId: string;
    message?: string;
  }): { revision: RelayRevisionSummary; branches: RelayBranchInfo[]; branchId: string } {
    const watched = this.getScopedWatchedFiles();
    if (watched.length === 0) {
      throw new Error("No watched .qmd files inside repository to restore.");
    }

    // Preserve any uncommitted undescribed edits before restoring
    const wcBefore = this.getJjWorkingCopyCommit();
    const bookmarksBefore = this.getJjBookmarks();
    const activeBookmark =
      (wcBefore.parentCommitId &&
        bookmarksBefore.find((b) => b.commitId === wcBefore.parentCommitId)) ||
      bookmarksBefore.find((b) => b.commitId === wcBefore.commitId);

    if (wcBefore.description.trim().length === 0 && wcBefore.parentCommitId) {
      const baseFiles = this.readWatchedFilesAtRev(wcBefore.parentCommitId);
      const liveFiles = this.getCurrentLiveWatchedFiles();
      const { stats } = computeWatchedDiffs(baseFiles, liveFiles);
      if (stats.filesChanged > 0) {
        runCmdOrThrow(
          ["jj", "--no-pager", "describe", "-m", "Auto-checkpoint before rollback"],
          this.repoRoot,
          "Saving pre-rollback jj checkpoint",
        );
        if (activeBookmark) {
          runCmdOrThrow(
            ["jj", "--no-pager", "bookmark", "set", activeBookmark.name, "-r", "@"],
            this.repoRoot,
            "Advancing bookmark before rollback",
          );
        }
        runCmdOrThrow(["jj", "--no-pager", "new"], this.repoRoot, "Starting rollback jj change");
      }
    } else if (wcBefore.description.trim().length > 0) {
      runCmdOrThrow(["jj", "--no-pager", "new"], this.repoRoot, "Starting rollback jj change");
    }

    // Restore ONLY watched `.qmd` files from targetRevId (never touches unrelated files!)
    runCmdOrThrow(
      [
        "jj",
        "--no-pager",
        "restore",
        "--from",
        options.targetRevId,
        "--",
        ...watched.map((w) => w.repoRel),
      ],
      this.repoRoot,
      `Restoring watched files from ${options.targetRevId}`,
    );

    const finalMsg = options.message?.trim() || `Restored ${options.targetRevId}`;
    runCmdOrThrow(
      ["jj", "--no-pager", "describe", "-m", finalMsg],
      this.repoRoot,
      "Describing rollback jj revision",
    );
    const rollbackCommitId = runCmdOrThrow(
      ["jj", "--no-pager", "log", "-r", "@", "--no-graph", "-T", "commit_id"],
      this.repoRoot,
      "Reading rollback jj commit ID",
    );
    if (activeBookmark) {
      runCmdOrThrow(
        ["jj", "--no-pager", "bookmark", "set", activeBookmark.name, "-r", "@"],
        this.repoRoot,
        `Advancing jj bookmark "${activeBookmark.name}" after rollback`,
      );
    }
    runCmdOrThrow(["jj", "--no-pager", "new"], this.repoRoot, "Creating clean jj working copy after rollback");

    const snap = this.getJjSnapshot();
    const shortId = shortRevId(rollbackCommitId);
    const rev = snap.payload.revisions.find((r) => r.id === shortId) ?? {
      id: shortId,
      parentId: wcBefore.parentCommitId ? shortRevId(wcBefore.parentCommitId) : null,
      branchId: snap.activeBranchId,
      pass1VersionId: "local",
      kind: "rollback" as const,
      authors: [],
      message: finalMsg,
      stats: { filesChanged: watched.length, linesAdded: 0, linesRemoved: 0 },
      restoredFrom: options.targetRevId,
      createdAt: new Date().toISOString(),
    };
    return {
      revision: { ...rev, kind: "rollback", restoredFrom: options.targetRevId },
      branches: snap.payload.branches,
      branchId: snap.activeBranchId,
    };
  }

  private createJjBranch(
    branchName: string,
    fromRevId?: string,
  ): {
    branch: RelayBranchInfo;
    revision: RelayRevisionSummary | null;
    branches: RelayBranchInfo[];
    branchId: string;
  } {
    const existing = this.getJjBookmarks();
    if (existing.some((b) => b.name === branchName)) {
      throw new Error(`Bookmark "${branchName}" already exists.`);
    }

    const snapBefore = this.getJjSnapshot();
    const activeBr = snapBefore.payload.branches.find((b) => b.id === snapBefore.activeBranchId);
    const targetRev = fromRevId || activeBr?.headRevisionId || "@";

    runCmdOrThrow(
      ["jj", "--no-pager", "bookmark", "create", branchName, "-r", targetRev],
      this.repoRoot,
      `Creating jj bookmark "${branchName}"`,
    );
    runCmdOrThrow(
      ["jj", "--no-pager", "new", branchName],
      this.repoRoot,
      `Switching working copy to new bookmark "${branchName}"`,
    );

    const snap = this.getJjSnapshot();
    const branch = snap.payload.branches.find((b) => b.id === branchName);
    if (!branch) {
      throw new Error(`Created bookmark "${branchName}", but failed to reload branch list.`);
    }
    const rev = snap.payload.revisions.find((r) => r.id === branch.headRevisionId) ?? null;
    return {
      branch,
      revision: rev,
      branches: snap.payload.branches,
      branchId: branch.id,
    };
  }

  private switchJjBranch(branchId: string): { branchId: string; branches: RelayBranchInfo[] } {
    const bookmarks = this.getJjBookmarks();
    if (!bookmarks.some((b) => b.name === branchId)) {
      throw new Error(`Unknown jj bookmark: "${branchId}"`);
    }
    runCmdOrThrow(
      ["jj", "--no-pager", "new", branchId],
      this.repoRoot,
      `Switching jj working copy to "${branchId}"`,
    );
    const snap = this.getJjSnapshot();
    return {
      branchId: snap.activeBranchId,
      branches: snap.payload.branches,
    };
  }

  // --- Git (`git`) Implementation ---

  private getGitHeadInfo(): { branch: string; commitId: string | null } {
    const headCommitRes = runCmd(["git", "rev-parse", "HEAD"], this.repoRoot);
    const commitId = headCommitRes.exitCode === 0 ? headCommitRes.stdout.trim() : null;
    const symRes = runCmd(["git", "symbolic-ref", "--short", "HEAD"], this.repoRoot);
    const branch = symRes.exitCode === 0 && symRes.stdout.trim() ? symRes.stdout.trim() : "HEAD";
    return { branch, commitId };
  }

  private getGitNumstatsByCommit(watchedRepoRels: string[]): Map<string, RevisionDiffStats> {
    const map = new Map<string, RevisionDiffStats>();
    const args = [
      "git",
      "log",
      "--all",
      "--max-count=50",
      "--numstat",
      "--format=PROZEN_COMMIT:%H",
    ];
    if (watchedRepoRels.length > 0) {
      args.push("--", ...watchedRepoRels);
    }
    const res = runCmd(args, this.repoRoot);
    if (res.exitCode !== 0) return map;

    let currentHash: string | null = null;
    for (const line of res.stdout.split(/\r?\n/)) {
      if (line.startsWith("PROZEN_COMMIT:")) {
        currentHash = line.slice("PROZEN_COMMIT:".length).trim();
        if (!map.has(currentHash)) {
          map.set(currentHash, { filesChanged: 0, linesAdded: 0, linesRemoved: 0 });
        }
        continue;
      }
      if (!currentHash || !line.trim()) continue;
      const parts = line.split("\t");
      if (parts.length >= 3) {
        const added = Number(parts[0]) || 0;
        const removed = Number(parts[1]) || 0;
        const st = map.get(currentHash)!;
        st.filesChanged++;
        st.linesAdded += added;
        st.linesRemoved += removed;
      }
    }
    return map;
  }

  private getGitSnapshot(): LocalHistorySnapshot {
    const head = this.getGitHeadInfo();
    const watched = this.getScopedWatchedFiles();
    const watchedRepoRels = watched.map((w) => w.repoRel);

    const refsRes = runCmd(
      [
        "git",
        "for-each-ref",
        "--format=%(refname:short)%09%(objectname)%09%(creatordate:iso-strict)%09%(authorname)%09%(authoremail)",
        "refs/heads",
      ],
      this.repoRoot,
    );

    const branches: RelayBranchInfo[] = [];
    if (refsRes.exitCode === 0) {
      for (const line of refsRes.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [name, obj, createdAt, authorName, authorEmail] = line.split("\t");
        if (!name || !obj) continue;
        const cleanEmail = authorEmail?.replace(/^<|>$/g, "");
        const shortHead = shortRevId(obj);
        branches.push({
          id: name,
          name,
          baseRevisionId: shortHead,
          headRevisionId: shortHead,
          pass1VersionId: "local",
          createdBy: formatAuthorLabel(authorName, cleanEmail),
          createdAt: createdAt || new Date().toISOString(),
          status: "active",
        });
      }
    }

    if (head.branch === "HEAD" && head.commitId) {
      const shortHead = shortRevId(head.commitId);
      branches.unshift({
        id: "HEAD",
        name: "detached (HEAD)",
        baseRevisionId: shortHead,
        headRevisionId: shortHead,
        pass1VersionId: "local",
        createdBy: "local",
        createdAt: new Date().toISOString(),
        status: "active",
      });
    }

    const logRes = runCmd(
      [
        "git",
        "log",
        "--all",
        "--max-count=50",
        "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e",
      ],
      this.repoRoot,
    );

    interface RawGitCommit {
      hash: string;
      parents: string[];
      authorName: string;
      authorEmail: string;
      createdAt: string;
      subject: string;
    }

    const rawCommits: RawGitCommit[] = [];
    if (logRes.exitCode === 0) {
      for (const record of logRes.stdout.split("\x1e")) {
        const trimmed = record.trim();
        if (!trimmed) continue;
        const [hash, parentsRaw, authorName, authorEmail, createdAt, subject] = trimmed.split("\x1f");
        if (!hash) continue;
        rawCommits.push({
          hash,
          parents: parentsRaw ? parentsRaw.trim().split(/\s+/).filter(Boolean) : [],
          authorName: authorName ?? "",
          authorEmail: authorEmail ?? "",
          createdAt: createdAt || new Date().toISOString(),
          subject: subject ?? "",
        });
      }
    }

    const statsByHash = this.getGitNumstatsByCommit(watchedRepoRels);
    const commitByHash = new Map(rawCommits.map((c) => [c.hash, c]));
    const fullHashByShort = new Map(rawCommits.map((c) => [shortRevId(c.hash), c.hash]));

    const activeBranchId =
      branches.find((b) => b.id === head.branch)?.id ?? branches[0]?.id ?? head.branch;

    // Assign branch ownership so active branch timeline and graph lanes stay tidy
    const branchIdByHash = new Map<string, string>();
    const orderedBranches = [...branches].sort((a, b) => {
      if (a.id === activeBranchId) return -1;
      if (b.id === activeBranchId) return 1;
      if (a.id === "main") return -1;
      if (b.id === "main") return 1;
      return a.name.localeCompare(b.name);
    });
    for (const br of orderedBranches) {
      let curHash = fullHashByShort.get(br.headRevisionId);
      const seen = new Set<string>();
      while (curHash && !seen.has(curHash)) {
        seen.add(curHash);
        if (!branchIdByHash.has(curHash)) {
          branchIdByHash.set(curHash, br.id);
        }
        const entry = commitByHash.get(curHash);
        const firstParent = entry?.parents[0];
        curHash = firstParent && commitByHash.has(firstParent) ? firstParent : undefined;
      }
    }

    const revisions: RelayRevisionSummary[] = rawCommits.map((c) => {
      const firstParent = c.parents[0];
      const validParent =
        firstParent && commitByHash.has(firstParent) ? shortRevId(firstParent) : null;
      return {
        id: shortRevId(c.hash),
        parentId: validParent,
        branchId: branchIdByHash.get(c.hash) ?? activeBranchId,
        pass1VersionId: "local",
        kind: classifyCommitKind(c.subject, c.parents.length === 0),
        authors: [formatAuthorLabel(c.authorName, c.authorEmail)],
        message: c.subject || "(no message)",
        stats: statsByHash.get(c.hash) ?? { filesChanged: 0, linesAdded: 0, linesRemoved: 0 },
        restoredFrom: null,
        createdAt: c.createdAt,
      };
    });

    // Compute live working copy summary against HEAD
    const workingCopy: Record<string, WorkingCopyDiffSummary> = {};
    if (activeBranchId) {
      const baseFiles = head.commitId ? this.readWatchedFilesAtRev(head.commitId) : {};
      const liveFiles = this.getCurrentLiveWatchedFiles();
      const { stats, changedFiles } = computeWatchedDiffs(baseFiles, liveFiles);
      if (stats.filesChanged > 0) {
        workingCopy[activeBranchId] = {
          branchId: activeBranchId,
          parentId: head.commitId ? shortRevId(head.commitId) : "",
          stats,
          changedFiles,
          authors: [],
        };
      }
    }

    return {
      activeBranchId,
      payload: {
        sessionId: "local-git",
        rootFile: this.rootFile,
        branches,
        revisions,
        ...(Object.keys(workingCopy).length > 0 ? { workingCopy } : {}),
      },
    };
  }

  private stageAndCommitWatchedGitFiles(message: string): string | null {
    const watched = this.getScopedWatchedFiles();
    if (watched.length === 0) return null;
    const repoRels = watched.map((w) => w.repoRel);

    const statusRes = runCmd(
      ["git", "status", "--porcelain", "--", ...repoRels],
      this.repoRoot,
    );
    if (statusRes.exitCode !== 0 || !statusRes.stdout.trim()) {
      return null;
    }

    // Add ONLY untracked watched files so `git commit --only -- <watched>` can commit them
    // without touching any unrelated files staged in the user's git index!
    const untrackedWatched: string[] = [];
    for (const line of statusRes.stdout.split(/\r?\n/)) {
      if (line.startsWith("?? ")) {
        const rel = line.slice(3).trim();
        if (rel) untrackedWatched.push(rel);
      }
    }
    if (untrackedWatched.length > 0) {
      runCmdOrThrow(
        ["git", "add", "--", ...untrackedWatched],
        this.repoRoot,
        "Staging new watched .qmd files",
      );
    }

    const identityFlags = getGitIdentityFlags(this.repoRoot);
    const hasHead = runCmd(["git", "rev-parse", "--verify", "HEAD"], this.repoRoot).exitCode === 0;
    if (hasHead) {
      runCmdOrThrow(
        ["git", ...identityFlags, "commit", "--only", "-m", message, "--", ...repoRels],
        this.repoRoot,
        "Creating scoped git checkpoint commit",
      );
    } else {
      // Unborn repository: stage only watched files and create initial commit
      runCmdOrThrow(
        ["git", "add", "--", ...repoRels],
        this.repoRoot,
        "Staging watched .qmd files for initial commit",
      );
      runCmdOrThrow(
        ["git", ...identityFlags, "commit", "-m", message, "--", ...repoRels],
        this.repoRoot,
        "Creating initial git checkpoint commit",
      );
    }

    return runCmdOrThrow(["git", "rev-parse", "HEAD"], this.repoRoot, "Reading git HEAD");
  }

  private createGitCheckpoint(options: {
    message?: string;
    author?: string;
  }): { revision: RelayRevisionSummary | null; branches: RelayBranchInfo[]; branchId: string } {
    const finalMsg = options.message?.trim() || "Saved checkpoint";
    const commitHash = this.stageAndCommitWatchedGitFiles(finalMsg);
    const snap = this.getGitSnapshot();
    const rev = commitHash
      ? snap.payload.revisions.find((r) => r.id === shortRevId(commitHash)) ?? null
      : null;
    return {
      revision: rev,
      branches: snap.payload.branches,
      branchId: snap.activeBranchId,
    };
  }

  private rollbackGit(options: {
    targetRevId: string;
    message?: string;
  }): { revision: RelayRevisionSummary; branches: RelayBranchInfo[]; branchId: string } {
    const watched = this.getScopedWatchedFiles();
    if (watched.length === 0) {
      throw new Error("No watched .qmd files inside repository to restore.");
    }
    const repoRels = watched.map((w) => w.repoRel);

    // Non-destructive: preserve any uncommitted watched-file edits before restoring
    this.stageAndCommitWatchedGitFiles("Auto-checkpoint before rollback");

    // Restore ONLY watched `.qmd` files from targetRevId (never touches unrelated files!)
    runCmdOrThrow(
      ["git", "checkout", options.targetRevId, "--", ...repoRels],
      this.repoRoot,
      `Restoring watched files from ${options.targetRevId}`,
    );

    const finalMsg = options.message?.trim() || `Restored ${options.targetRevId}`;
    const rollbackHash = this.stageAndCommitWatchedGitFiles(finalMsg);
    const snap = this.getGitSnapshot();
    const head = this.getGitHeadInfo();
    const effectiveId = rollbackHash
      ? shortRevId(rollbackHash)
      : head.commitId
        ? shortRevId(head.commitId)
        : options.targetRevId;
    const found = snap.payload.revisions.find((r) => r.id === effectiveId);
    const rev: RelayRevisionSummary = found
      ? { ...found, kind: "rollback", restoredFrom: options.targetRevId }
      : {
          id: effectiveId,
          parentId: null,
          branchId: snap.activeBranchId,
          pass1VersionId: "local",
          kind: "rollback",
          authors: [],
          message: finalMsg,
          stats: { filesChanged: 0, linesAdded: 0, linesRemoved: 0 },
          restoredFrom: options.targetRevId,
          createdAt: new Date().toISOString(),
        };
    return {
      revision: rev,
      branches: snap.payload.branches,
      branchId: snap.activeBranchId,
    };
  }

  private assertGitTreeCleanForSwitch(action: string): void {
    const diffTracked = runCmd(["git", "diff", "--name-only"], this.repoRoot);
    const diffStaged = runCmd(["git", "diff", "--cached", "--name-only"], this.repoRoot);
    if (diffTracked.stdout.trim().length > 0 || diffStaged.stdout.trim().length > 0) {
      throw new Error(
        `Cannot ${action}: working tree has uncommitted git changes. Save a checkpoint or commit/stash your changes first.`,
      );
    }
  }

  private createGitBranch(
    branchName: string,
    fromRevId?: string,
  ): {
    branch: RelayBranchInfo;
    revision: RelayRevisionSummary | null;
    branches: RelayBranchInfo[];
    branchId: string;
  } {
    const head = this.getGitHeadInfo();
    const existsRef = runCmd(
      ["git", "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
      this.repoRoot,
    );
    if (existsRef.exitCode === 0) {
      throw new Error(`Git branch "${branchName}" already exists.`);
    }

    const switchingBase =
      Boolean(fromRevId) &&
      (!head.commitId || !head.commitId.startsWith(fromRevId!));
    if (switchingBase) {
      this.assertGitTreeCleanForSwitch(`create branch "${branchName}" from ${fromRevId}`);
    }

    const args = fromRevId
      ? ["git", "checkout", "-b", branchName, fromRevId]
      : ["git", "checkout", "-b", branchName];
    runCmdOrThrow(args, this.repoRoot, `Creating git branch "${branchName}"`);

    const snap = this.getGitSnapshot();
    const branch = snap.payload.branches.find((b) => b.id === branchName);
    if (!branch) {
      throw new Error(`Created git branch "${branchName}", but failed to reload branch list.`);
    }
    const rev = snap.payload.revisions.find((r) => r.id === branch.headRevisionId) ?? null;
    return {
      branch,
      revision: rev,
      branches: snap.payload.branches,
      branchId: branch.id,
    };
  }

  private switchGitBranch(branchId: string): { branchId: string; branches: RelayBranchInfo[] } {
    const head = this.getGitHeadInfo();
    if (head.branch === branchId) {
      const snap = this.getGitSnapshot();
      return { branchId: snap.activeBranchId, branches: snap.payload.branches };
    }
    const existsRef = runCmd(
      ["git", "show-ref", "--verify", "--quiet", `refs/heads/${branchId}`],
      this.repoRoot,
    );
    if (existsRef.exitCode !== 0) {
      throw new Error(`Unknown git branch: "${branchId}"`);
    }
    this.assertGitTreeCleanForSwitch(`switch to branch "${branchId}"`);
    runCmdOrThrow(["git", "switch", branchId], this.repoRoot, `Switching git branch to "${branchId}"`);
    const snap = this.getGitSnapshot();
    return {
      branchId: snap.activeBranchId,
      branches: snap.payload.branches,
    };
  }
}
