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

export interface RelayAssetStore {
  has(key: string): Promise<boolean>;
  get(key: string): Promise<StoredAsset | null>;
  put(key: string, body: Uint8Array, contentType: string): Promise<void>;
  delete(key: string): Promise<void>;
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

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    this.store.set(key, { body: new Uint8Array(body), contentType });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  public size(): number {
    return this.store.size;
  }
}
