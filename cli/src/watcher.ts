import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { shortHash } from "@prozen/shared";

export interface WatcherCallbacks {
  onQmdChange: (absPath: string, content: string) => void;
  onCssChange: (absPath: string) => void;
  onBibChange: (absPath: string) => void;
  onConfigChange?: (absPath: string) => void;
}

/**
 * OS file watcher that watches parent directories rather than individual file inodes,
 * ensuring atomic save-via-rename workflows (Neovim, VS Code, Zed) never drop events.
 */
export class ProjectWatcher {
  private dirWatchers = new Map<string, FSWatcher>();
  private watchedByDir = new Map<string, Map<string, string>>();
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private lastContentHash = new Map<string, string>();
  private callbacks: WatcherCallbacks;
  private debounceMs: number;

  constructor(callbacks: WatcherCallbacks, debounceMs = 40) {
    this.callbacks = callbacks;
    this.debounceMs = debounceMs;
  }

  /**
   * Record the latest content streamed from an editor over WS so a subsequent
   * disk save of the identical content does not trigger a redundant patch.
   */
  public recordExternalContent(absPath: string, content: string): void {
    this.lastContentHash.set(resolve(absPath), shortHash(content, 16));
  }

  public setWatchedFiles(files: string[]): void {
    const nextByDir = new Map<string, Map<string, string>>();
    for (const f of files) {
      const abs = resolve(f);
      const dir = dirname(abs);
      const name = basename(abs);
      let map = nextByDir.get(dir);
      if (!map) {
        map = new Map();
        nextByDir.set(dir, map);
      }
      map.set(name, abs);

      if (!this.lastContentHash.has(abs) && existsSync(abs)) {
        try {
          this.lastContentHash.set(abs, shortHash(readFileSync(abs, "utf8"), 16));
        } catch {
          // Ignore unreadable initial file
        }
      }
    }

    // Close watchers for directories no longer needed
    for (const [dir, watcher] of this.dirWatchers.entries()) {
      if (!nextByDir.has(dir)) {
        watcher.close();
        this.dirWatchers.delete(dir);
      }
    }

    this.watchedByDir = nextByDir;

    // Open watchers for new directories
    for (const dir of nextByDir.keys()) {
      if (this.dirWatchers.has(dir) || !existsSync(dir)) continue;
      try {
        const w = watch(dir, (_eventType, filename) => {
          if (!filename) return;
          const name = filename.toString();
          const abs = this.watchedByDir.get(dir)?.get(name);
          if (abs) {
            this.scheduleHandle(abs);
          }
        });
        w.on("error", () => {
          // Ignore transient watcher errors on removed directories
        });
        this.dirWatchers.set(dir, w);
      } catch {
        // Directory cannot be watched
      }
    }
  }

  private scheduleHandle(absPath: string): void {
    const prev = this.debounceTimers.get(absPath);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(() => {
      this.debounceTimers.delete(absPath);
      this.handleFileEvent(absPath);
    }, this.debounceMs);

    this.debounceTimers.set(absPath, timer);
  }

  private handleFileEvent(absPath: string): void {
    if (!existsSync(absPath)) return;
    let content: string;
    try {
      content = readFileSync(absPath, "utf8");
    } catch {
      return;
    }

    const hash = shortHash(content, 16);
    if (this.lastContentHash.get(absPath) === hash) {
      return;
    }
    this.lastContentHash.set(absPath, hash);

    const name = basename(absPath).toLowerCase();
    const ext = extname(absPath).toLowerCase();
    if (name === "_quarto.yml" || name === "_quarto.yaml") {
      this.callbacks.onConfigChange?.(absPath);
    } else if (ext === ".qmd" || ext === ".md") {
      this.callbacks.onQmdChange(absPath, content);
    } else if (ext === ".css" || ext === ".scss") {
      this.callbacks.onCssChange(absPath);
    } else if (ext === ".bib") {
      this.callbacks.onBibChange(absPath);
    }
  }

  public close(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const w of this.dirWatchers.values()) {
      w.close();
    }
    this.dirWatchers.clear();
    this.watchedByDir.clear();
  }
}
