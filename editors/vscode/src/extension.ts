import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as cp from "node:child_process";
import * as vscode from "vscode";

interface SessionEntry {
  port: number;
  pid: number;
  rootFile: string;
  docDir: string;
  watchedFiles: string[];
}

interface SessionsLockfile {
  version: number;
  sessions: Record<string, SessionEntry>;
}

let ws: WebSocket | null = null;
let connectedPort: number | null = null;
let childProc: cp.ChildProcess | null = null;
let scrollSyncEnabled = true;
let textTimer: ReturnType<typeof setTimeout> | undefined;
let cursorTimer: ReturnType<typeof setTimeout> | undefined;

function canonical(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function getSessionsPath(): string {
  if (process.env.PROZEN_SESSIONS_FILE) {
    return process.env.PROZEN_SESSIONS_FILE;
  }
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  if (runtimeDir && fs.existsSync(runtimeDir)) {
    return path.join(runtimeDir, "prozen", "sessions.json");
  }
  const cacheHome = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(cacheHome, "prozen", "sessions.json");
}

function discoverSession(filePath: string): SessionEntry | null {
  const sessionsPath = getSessionsPath();
  if (!fs.existsSync(sessionsPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(sessionsPath, "utf8")) as SessionsLockfile;
    const target = canonical(filePath);
    const entries = Object.values(data.sessions ?? {});
    for (const entry of entries) {
      if (entry.rootFile === target || entry.watchedFiles?.includes(target)) {
        return entry;
      }
    }
    for (const entry of entries) {
      if (entry.docDir && target.startsWith(entry.docDir + path.sep)) {
        return entry;
      }
    }
  } catch {
    // Ignore invalid lockfile
  }
  return null;
}

function disconnectWs(): void {
  if (ws) {
    try {
      ws.close();
    } catch {
      // Ignore
    }
    ws = null;
  }
  connectedPort = null;
}

function connectWs(port: number): void {
  if (connectedPort === port && ws && ws.readyState === WebSocket.OPEN) {
    return;
  }
  disconnectWs();
  connectedPort = port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/__prozen/ws`);
  ws = socket;

  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ type: "hello", role: "editor", editor: "vscode" }));
  });

  socket.addEventListener("close", () => {
    if (ws === socket) {
      ws = null;
      connectedPort = null;
    }
  });
}

function ensureConnected(filePath: string): boolean {
  const session = discoverSession(filePath);
  if (!session) return false;
  connectWs(session.port);
  return true;
}

function sendJson(payload: unknown): void {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const startCmd = vscode.commands.registerCommand("prozen.start", () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage("Prozen: Open a .qmd file first.");
      return;
    }
    const filePath = editor.document.uri.fsPath;
    const existing = discoverSession(filePath);
    if (existing) {
      connectWs(existing.port);
      vscode.window.showInformationMessage(`Prozen: Attached on port ${existing.port}`);
      return;
    }

    const bin = vscode.workspace.getConfiguration("prozen").get<string>("binaryPath") || "prozen";
    childProc?.kill();
    childProc = cp.spawn(bin, [filePath], { stdio: ["ignore", "pipe", "pipe"] });
    childProc.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (text.includes("Live preview ready at")) {
        ensureConnected(filePath);
        vscode.window.showInformationMessage(text.trim());
      }
    });
    childProc.on("exit", () => {
      childProc = null;
      disconnectWs();
    });
  });

  const syncCmd = vscode.commands.registerCommand("prozen.sync", () => {
    const filePath = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (filePath && ensureConnected(filePath)) {
      sendJson({ type: "resync_request" });
      vscode.window.showInformationMessage("Prozen: Background Pass-1 preview re-sync started.");
    } else {
      vscode.window.showWarningMessage("Prozen: No active preview session found.");
    }
  });

  const renderCmd = vscode.commands.registerCommand("prozen.render", () => {
    const filePath = vscode.window.activeTextEditor?.document.uri.fsPath;
    if (filePath && ensureConnected(filePath)) {
      sendJson({ type: "render_request" });
      vscode.window.showInformationMessage("Prozen: Background full Quarto render started.");
    } else {
      vscode.window.showWarningMessage("Prozen: No active preview session found.");
    }
  });

  const scrollCmd = vscode.commands.registerCommand("prozen.toggleScrollSync", () => {
    scrollSyncEnabled = !scrollSyncEnabled;
    vscode.window.showInformationMessage(
      `Prozen: Scroll sync ${scrollSyncEnabled ? "enabled" : "disabled"}.`,
    );
  });

  const stopCmd = vscode.commands.registerCommand("prozen.stop", () => {
    disconnectWs();
    if (childProc) {
      childProc.kill();
      childProc = null;
    }
    vscode.window.showInformationMessage("Prozen: Preview stopped.");
  });

  const onTextChange = vscode.workspace.onDidChangeTextDocument((ev) => {
    const filePath = ev.document.uri.fsPath;
    if (!filePath.endsWith(".qmd") && !filePath.endsWith(".md")) return;

    if (textTimer) clearTimeout(textTimer);
    textTimer = setTimeout(() => {
      if (!ensureConnected(filePath)) return;
      const active = vscode.window.activeTextEditor;
      const cursorLine =
        active && active.document.uri.fsPath === filePath
          ? active.selection.active.line + 1
          : undefined;
      sendJson({
        type: "buffer_update",
        file: canonical(filePath),
        content: ev.document.getText(),
        cursorLine,
      });
    }, 50);
  });

  const onSelection = vscode.window.onDidChangeTextEditorSelection((ev) => {
    if (!scrollSyncEnabled) return;
    const filePath = ev.textEditor.document.uri.fsPath;
    if (!filePath.endsWith(".qmd") && !filePath.endsWith(".md")) return;

    if (cursorTimer) clearTimeout(cursorTimer);
    cursorTimer = setTimeout(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      sendJson({
        type: "cursor_move",
        file: canonical(filePath),
        line: ev.selections[0]?.active.line ? ev.selections[0].active.line + 1 : 1,
      });
    }, 150);
  });

  context.subscriptions.push(startCmd, syncCmd, renderCmd, scrollCmd, stopCmd, onTextChange, onSelection);
}

export function deactivate(): void {
  disconnectWs();
  childProc?.kill();
  childProc = null;
}
