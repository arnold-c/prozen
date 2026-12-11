import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { RelayAssetStore, StoredAsset, StoredAssetStream } from "./storage.ts";

/**
 * Local-disk content-addressed asset store (`RelayAssetStore`) for self-hosted
 * `prozen relay serve` deployments (VPS, university server, Docker volume, Fly.io volume).
 *
 * Uses atomic writes and streaming `Bun.file().stream()` reads so large Pass-1 HTML
 * files and figures don't buffer unnecessarily in RAM.
 */
export class FsAssetStore implements RelayAssetStore {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    mkdirSync(this.rootDir, { recursive: true });
  }

  private resolveSafePath(key: string): { dataPath: string; metaPath: string } {
    const cleaned = key.replace(/^\/+/, "");
    if (!cleaned || cleaned.includes("..") || cleaned.includes("\0") || cleaned.includes("\\")) {
      throw new Error(`Unsafe asset key: "${key}"`);
    }
    const dataPath = resolve(this.rootDir, cleaned);
    if (!dataPath.startsWith(this.rootDir + "/")) {
      throw new Error(`Asset key escapes storage root: "${key}"`);
    }
    return { dataPath, metaPath: `${dataPath}.meta.json` };
  }

  private readContentType(metaPath: string): string {
    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as { contentType?: string };
      return parsed.contentType || "application/octet-stream";
    } catch {
      return "application/octet-stream";
    }
  }

  private writeMeta(metaPath: string, contentType: string): void {
    const tmp = `${metaPath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ contentType }), "utf8");
    renameSync(tmp, metaPath);
  }

  async has(key: string): Promise<boolean> {
    const { dataPath } = this.resolveSafePath(key);
    try {
      return statSync(dataPath).isFile();
    } catch {
      return false;
    }
  }

  async get(key: string): Promise<StoredAsset | null> {
    const { dataPath, metaPath } = this.resolveSafePath(key);
    if (!existsSync(dataPath)) return null;
    const body = new Uint8Array(readFileSync(dataPath));
    return {
      body,
      contentType: this.readContentType(metaPath),
    };
  }

  async getStream(key: string): Promise<StoredAssetStream | null> {
    const { dataPath, metaPath } = this.resolveSafePath(key);
    let size: number;
    try {
      const st = statSync(dataPath);
      if (!st.isFile()) return null;
      size = st.size;
    } catch {
      return null;
    }
    const file = Bun.file(dataPath);
    return {
      body: file.stream() as unknown as ReadableStream<Uint8Array>,
      contentType: this.readContentType(metaPath),
      size,
    };
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    const { dataPath, metaPath } = this.resolveSafePath(key);
    mkdirSync(dirname(dataPath), { recursive: true });
    const tmp = `${dataPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, body);
    renameSync(tmp, dataPath);
    this.writeMeta(metaPath, contentType);
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>, contentType: string): Promise<void> {
    const { dataPath, metaPath } = this.resolveSafePath(key);
    mkdirSync(dirname(dataPath), { recursive: true });
    const tmp = `${dataPath}.${process.pid}.${Date.now()}.tmp`;
    const writer = Bun.file(tmp).writer();
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) writer.write(value);
      }
      await writer.end();
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    } finally {
      reader.releaseLock();
    }
    renameSync(tmp, dataPath);
    this.writeMeta(metaPath, contentType);
  }

  async delete(key: string): Promise<void> {
    const { dataPath, metaPath } = this.resolveSafePath(key);
    for (const p of [dataPath, metaPath]) {
      try {
        if (existsSync(p)) unlinkSync(p);
      } catch {
        // Ignore missing
      }
    }
  }

  async purgeAll(prefix?: string): Promise<number> {
    if (!existsSync(this.rootDir)) return 0;
    let deleted = 0;
    const walk = (dir: string, relBase: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(full, rel);
          try {
            if (readdirSync(full).length === 0) rmSync(full, { recursive: true, force: true });
          } catch {
            // Ignore cleanup failure
          }
        } else if (entry.isFile()) {
          if (entry.name.endsWith(".meta.json")) {
            const baseRel = rel.slice(0, -".meta.json".length);
            if (!prefix || baseRel.startsWith(prefix)) {
              try {
                unlinkSync(full);
              } catch {
                // Ignore
              }
            }
          } else if (!prefix || rel.startsWith(prefix)) {
            try {
              unlinkSync(full);
              deleted++;
            } catch {
              // Ignore
            }
          }
        }
      }
    };
    walk(this.rootDir, "");
    return deleted;
  }
}
