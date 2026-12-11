import type { RelayAssetStore, StoredAsset, StoredAssetStream } from "./storage.ts";

/**
 * Provider-agnostic S3-compatible `RelayAssetStore` using pure WebCrypto AWS Signature
 * Version 4 (zero external SDK dependencies).
 *
 * Works with any S3-compatible object storage service:
 * - AWS S3
 * - Backblaze B2
 * - Cloudflare R2 (S3 API)
 * - Tigris (Fly.io)
 * - DigitalOcean Spaces
 * - MinIO / Garage / SeaweedFS
 */

export interface S3AssetStoreConfig {
  /** Full S3 endpoint URL, e.g. `https://s3.us-east-1.amazonaws.com` or `https://s3.us-west-004.backblazeb2.com` */
  endpoint: string;
  /** Bucket name */
  bucket: string;
  /** AWS/S3 region (e.g. `"us-east-1"`, `"auto"`, `"us-west-004"`) */
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Optional key prefix inside the bucket (e.g. `"prozen/"`) */
  prefix?: string;
  /** Use path-style URLs (`endpoint/bucket/key`, default `true` for broad S3 compatibility) */
  forcePathStyle?: boolean;
  /** Optional custom fetch implementation (used in tests) */
  fetchFn?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** Optional clock override (for deterministic SigV4 tests) */
  now?: () => Date;
}

const enc = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? enc.encode(data) : new Uint8Array(data);
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(new Uint8Array(buf));
}

async function hmacSha256(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const rawKey = typeof key === "string" ? enc.encode(key) : new Uint8Array(key);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    rawKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, enc.encode(data));
  return new Uint8Array(sig);
}

function encodeRfc3986(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePath(path: string): string {
  return path
    .split("/")
    .map((seg) => encodeRfc3986(seg))
    .join("/");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso, // YYYYMMDDTHHMMSSZ
    dateStamp: iso.slice(0, 8), // YYYYMMDD
  };
}

export async function signS3Request(options: {
  method: string;
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payloadHash: string;
  extraHeaders?: Record<string, string>;
  now?: Date;
}): Promise<Record<string, string>> {
  const { amzDate, dateStamp } = formatAmzDate(options.now ?? new Date());
  const headersMap: Record<string, string> = {
    host: options.url.host,
    "x-amz-content-sha256": options.payloadHash,
    "x-amz-date": amzDate,
  };
  if (options.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      headersMap[k.toLowerCase()] = v.trim();
    }
  }

  const sortedHeaderKeys = Object.keys(headersMap).sort();
  const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headersMap[k]}\n`).join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const canonicalQuery = Array.from(options.url.searchParams.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const canonicalRequest = [
    options.method.toUpperCase(),
    options.url.pathname || "/",
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    options.payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${options.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256(`AWS4${options.secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, options.region);
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const authorization = `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {
    Authorization: authorization,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": options.payloadHash,
  };
  if (options.extraHeaders) {
    for (const [k, v] of Object.entries(options.extraHeaders)) {
      outHeaders[k] = v;
    }
  }
  return outHeaders;
}

export class S3AssetStore implements RelayAssetStore {
  private readonly endpoint: URL;
  private readonly bucket: string;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly prefix: string;
  private readonly forcePathStyle: boolean;
  private readonly fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  private readonly now: () => Date;

  constructor(config: S3AssetStoreConfig) {
    this.endpoint = new URL(config.endpoint.trim().replace(/\/+$/, ""));
    this.bucket = config.bucket.trim();
    this.region = config.region?.trim() || "us-east-1";
    this.accessKeyId = config.accessKeyId;
    this.secretAccessKey = config.secretAccessKey;
    this.prefix = (config.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.forcePathStyle = config.forcePathStyle !== false;
    this.fetchFn = config.fetchFn ?? ((input, init) => fetch(input, init));
    this.now = config.now ?? (() => new Date());
  }

  private buildObjectUrl(key: string): URL {
    const cleanKey = key.replace(/^\/+/, "");
    const fullKey = this.prefix ? `${this.prefix}/${cleanKey}` : cleanKey;
    const encodedKey = encodePath(fullKey);

    if (this.forcePathStyle) {
      const basePath = this.endpoint.pathname.replace(/\/+$/, "");
      return new URL(
        `${this.endpoint.origin}${basePath}/${encodeRfc3986(this.bucket)}/${encodedKey}`,
      );
    }
    return new URL(`${this.endpoint.protocol}//${this.bucket}.${this.endpoint.host}/${encodedKey}`);
  }

  private async signedFetch(
    method: string,
    key: string,
    options?: {
      payloadHash?: string;
      extraHeaders?: Record<string, string>;
      body?: BodyInit | null;
    },
  ): Promise<Response> {
    const url = this.buildObjectUrl(key);
    const payloadHash = options?.payloadHash ?? (await sha256Hex(""));
    const headers = await signS3Request({
      method,
      url,
      region: this.region,
      accessKeyId: this.accessKeyId,
      secretAccessKey: this.secretAccessKey,
      payloadHash,
      extraHeaders: options?.extraHeaders,
      now: this.now(),
    });
    return this.fetchFn(url.toString(), {
      method,
      headers,
      body: options?.body ?? undefined,
    });
  }

  async has(key: string): Promise<boolean> {
    const res = await this.signedFetch("HEAD", key);
    if (res.status === 200) return true;
    if (res.status === 404) return false;
    throw new Error(`S3 HEAD ${key} failed (${res.status})`);
  }

  async get(key: string): Promise<StoredAsset | null> {
    const res = await this.signedFetch("GET", key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 GET ${key} failed (${res.status})`);
    const body = new Uint8Array(await res.arrayBuffer());
    return {
      body,
      contentType: res.headers.get("content-type") || "application/octet-stream",
    };
  }

  async getStream(key: string): Promise<StoredAssetStream | null> {
    const res = await this.signedFetch("GET", key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`S3 GET ${key} failed (${res.status})`);
    const lenHeader = res.headers.get("content-length");
    const size = lenHeader && /^\d+$/.test(lenHeader) ? Number(lenHeader) : undefined;
    const body =
      res.body ??
      new ReadableStream<Uint8Array>({
        start(c) {
          c.close();
        },
      });
    return {
      body,
      contentType: res.headers.get("content-type") || "application/octet-stream",
      size,
    };
  }

  async put(key: string, body: Uint8Array, contentType: string): Promise<void> {
    const payloadHash = await sha256Hex(body);
    const res = await this.signedFetch("PUT", key, {
      payloadHash,
      extraHeaders: { "Content-Type": contentType },
      body: new Uint8Array(body),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(`S3 PUT ${key} failed (${res.status}): ${msg}`);
    }
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>, contentType: string): Promise<void> {
    // UNSIGNED-PAYLOAD enables single-pass streaming upload over HTTPS to S3-compatible stores
    const res = await this.signedFetch("PUT", key, {
      payloadHash: "UNSIGNED-PAYLOAD",
      extraHeaders: { "Content-Type": contentType },
      body,
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => "");
      throw new Error(`S3 PUT stream ${key} failed (${res.status}): ${msg}`);
    }
  }

  async delete(key: string): Promise<void> {
    const res = await this.signedFetch("DELETE", key);
    if (!res.ok && res.status !== 404) {
      throw new Error(`S3 DELETE ${key} failed (${res.status})`);
    }
  }
}
