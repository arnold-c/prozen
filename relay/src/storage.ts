/**
 * Runtime-agnostic storage adapters for the Prozen Relay so the exact same
 * SQLite revision DAG + Yjs CRDT session store runs identically on:
 * - Cloudflare Durable Objects (`ctx.storage.sql` + R2 `R2Bucket`)
 * - Bun (`bun:sqlite` + in-memory or disk asset store, used for tests & local relay)
 */

export type SqlParam = string | number | Uint8Array | null;

export interface RelaySqlStorage {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...params: SqlParam[]
  ): T[];
}

export interface StoredAsset {
  body: Uint8Array;
  contentType: string;
}

export interface StoredAssetStream {
  body: ReadableStream<Uint8Array>;
  contentType: string;
  size?: number;
}

export interface RelayAssetStore {
  has(key: string): Promise<boolean>;
  get(key: string): Promise<StoredAsset | null>;
  getStream?(key: string): Promise<StoredAssetStream | null>;
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  putStream?(key: string, body: ReadableStream<Uint8Array>, contentType: string): Promise<void>;
  delete(key: string): Promise<void>;
  purgeAll?(prefix?: string): Promise<number>;
}

/**
 * In-memory content-addressed asset store (for unit/integration tests and ephemeral dev relays).
 */
export class MemoryAssetStore implements RelayAssetStore {
  private readonly store = new Map<string, StoredAsset>();

  async has(key: string): Promise<boolean> {
    return this.store.has(key);
  }

  async get(key: string): Promise<StoredAsset | null> {
    return this.store.get(key) ?? null;
  }

  async getStream(key: string): Promise<StoredAssetStream | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    const copy = new Uint8Array(entry.body);
    return {
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(copy);
          controller.close();
        },
      }),
      contentType: entry.contentType,
      size: copy.byteLength,
    };
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    this.store.set(key, { body: new Uint8Array(body), contentType });
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>, contentType: string): Promise<void> {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    this.store.set(key, { body: merged, contentType });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async purgeAll(prefix?: string): Promise<number> {
    let deleted = 0;
    for (const k of Array.from(this.store.keys())) {
      if (!prefix || k.startsWith(prefix)) {
        this.store.delete(k);
        deleted++;
      }
    }
    return deleted;
  }

  public size(): number {
    return this.store.size;
  }
}
