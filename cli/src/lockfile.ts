import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import type { SessionEntry, SessionsLockfile } from "@prozen/shared";

/**
 * Port discovery lockfile (`sessions.json`) enabling editor plugins (Neovim, VS Code/Positron)
 * to automatically discover the running Prozen server for any watched file.
 */

export function canonicalPath(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function getSessionsFilePath(): string {
  if (process.env.PROZEN_SESSIONS_FILE) {
    return resolve(process.env.PROZEN_SESSIONS_FILE);
  }
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (runtimeDir && existsSync(runtimeDir)) {
    return join(runtimeDir, "prozen", "sessions.json");
  }
  const cacheBase = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(cacheBase, "prozen", "sessions.json");
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    // EPERM means the process exists but belongs to another user
    if (err && typeof err === "object" && "code" in err && (err as { code?: string }).code === "EPERM") {
      return true;
    }
    return false;
  }
}

export function readSessionsLockfile(lockfilePath = getSessionsFilePath()): SessionsLockfile {
  if (!existsSync(lockfilePath)) {
    return { version: 1, sessions: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(lockfilePath, "utf8")) as Partial<SessionsLockfile>;
    const sessions: Record<string, SessionEntry> = {};
    if (raw && raw.sessions && typeof raw.sessions === "object") {
      for (const [k, entry] of Object.entries(raw.sessions)) {
        if (entry && typeof entry.pid === "number" && isPidAlive(entry.pid)) {
          sessions[k] = entry;
        }
      }
    }
    return { version: 1, sessions };
  } catch {
    return { version: 1, sessions: {} };
  }
}

function writeSessionsLockfile(data: SessionsLockfile, lockfilePath = getSessionsFilePath()): void {
  const dir = dirname(lockfilePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${lockfilePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  renameSync(tmpPath, lockfilePath);
}

export function registerSession(
  entry: SessionEntry,
  lockfilePath = getSessionsFilePath(),
): void {
  const lockfile = readSessionsLockfile(lockfilePath);
  const key = canonicalPath(entry.rootFile);
  lockfile.sessions[key] = {
    ...entry,
    rootFile: key,
    docDir: canonicalPath(entry.docDir),
    projectDir: canonicalPath(entry.projectDir),
    watchedFiles: entry.watchedFiles.map(canonicalPath),
  };
  writeSessionsLockfile(lockfile, lockfilePath);
}

export function unregisterSession(
  rootFile: string,
  lockfilePath = getSessionsFilePath(),
): void {
  const lockfile = readSessionsLockfile(lockfilePath);
  const key = canonicalPath(rootFile);
  if (key in lockfile.sessions) {
    delete lockfile.sessions[key];
    writeSessionsLockfile(lockfile, lockfilePath);
  }
}

/**
 * Find the active session owning a given file path (checks exact watchedFiles match first,
 * then falls back to matching docDir/projectDir).
 */
export function findSessionForFile(
  filePath: string,
  lockfilePath = getSessionsFilePath(),
): SessionEntry | null {
  const target = canonicalPath(filePath);
  const lockfile = readSessionsLockfile(lockfilePath);
  const entries = Object.values(lockfile.sessions);

  for (const entry of entries) {
    if (entry.rootFile === target || entry.watchedFiles.includes(target)) {
      return entry;
    }
  }
  for (const entry of entries) {
    if (target.startsWith(entry.docDir + "/") || target.startsWith(entry.projectDir + "/")) {
      return entry;
    }
  }
  return null;
}
