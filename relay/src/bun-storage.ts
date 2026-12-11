import { Database } from "bun:sqlite";
import type { RelaySqlStorage, SqlParam } from "./storage.ts";

/**
 * Bun `bun:sqlite` adapter implementing `RelaySqlStorage` with the exact same
 * synchronous query contract as Cloudflare Durable Objects' `ctx.storage.sql`.
 */
export class BunSqliteStorage implements RelaySqlStorage {
  public readonly db: Database;

  constructor(filename = ":memory:") {
    this.db = new Database(filename);
    this.db.exec("PRAGMA journal_mode = WAL;");
  }

  exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...params: SqlParam[]
  ): T[] {
    const stmt = this.db.query<T, SqlParam[]>(query);
    const trimmed = query.trim().toUpperCase();
    if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA") || trimmed.includes("RETURNING")) {
      return stmt.all(...params);
    }
    stmt.run(...params);
    return [];
  }

  close(): void {
    this.db.close();
  }
}
