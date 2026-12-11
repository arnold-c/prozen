/**
 * Minimal ambient TypeScript interfaces for Cloudflare Workers, SQLite Durable Objects,
 * WebSocket Hibernation API, and R2 buckets so `relay/` typechecks cleanly without
 * requiring an external `@cloudflare/workers-types` install.
 */

export interface CfSqlCursor<T = Record<string, unknown>> {
  toArray(): T[];
}

export interface CfSqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): CfSqlCursor<T>;
}

export interface CfDurableObjectStorage {
  sql: CfSqlStorage;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface CfWebSocket extends WebSocket {
  accept?(): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface CfDurableObjectState {
  storage: CfDurableObjectStorage;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): CfWebSocket[];
}

export interface CfDurableObjectId {
  toString(): string;
}

export interface CfDurableObjectStub {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface CfDurableObjectNamespace {
  idFromName(name: string): CfDurableObjectId;
  get(id: CfDurableObjectId): CfDurableObjectStub;
}

export interface CfR2ObjectBody {
  body: ReadableStream<Uint8Array>;
  size?: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  httpMetadata?: { contentType?: string };
}

export interface CfR2ObjectsList {
  objects: Array<{ key: string }>;
  truncated: boolean;
  cursor?: string;
}

export interface CfR2Bucket {
  head(key: string): Promise<{ key: string } | null>;
  get(key: string): Promise<CfR2ObjectBody | null>;
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array> | string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  delete(key: string | string[]): Promise<void>;
  list?(options?: { prefix?: string; cursor?: string; limit?: number }): Promise<CfR2ObjectsList>;
}

export interface CfWebSocketPair {
  0: CfWebSocket;
  1: CfWebSocket;
}

export interface ProzenWorkerEnv {
  PROZEN_SESSIONS: CfDurableObjectNamespace;
  ASSETS_BUCKET: CfR2Bucket;
  /** Required secret for `/admin/*` host CLI routes (`wrangler secret put PROZEN_HOST_SECRET`) */
  PROZEN_HOST_SECRET: string;
  /** Optional host email automatically given `"host"` role when opening sessions in browser */
  PROZEN_HOST_EMAIL?: string;
  /** Cloudflare Zero Trust Access team domain (e.g. `myteam.cloudflareaccess.com`) */
  CF_ACCESS_TEAM_DOMAIN?: string;
  /** Cloudflare Access Application Audience (AUD) tag */
  CF_ACCESS_AUD?: string;
  /** Optional provider-agnostic OIDC RS256 JWKS configuration */
  PROZEN_OIDC_ISSUER?: string;
  PROZEN_OIDC_JWKS_URI?: string;
  PROZEN_OIDC_AUD?: string;
}
