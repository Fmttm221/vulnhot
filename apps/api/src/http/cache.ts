// Bounded in-process LRU response cache for public read-only API endpoints.
// Caches only 200 GET responses that explicitly declare `Cache-Control: public, ... s-maxage=N`.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { etagMatches } from "./respond.ts";

interface CachedApiResponse {
  body: Buffer;
  contentType: string;
  etag: string | null;
  vary: string | null;
  xAccelExpires: string | null;
  cacheControl: string;
  extraHeaders: Array<[string, string]>;
  expiresAt: number;
  size: number;
}

const MAX_ENTRIES = 256;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_ENTRY_BYTES = 1024 * 1024;

const COPY_HEADERS = [
  "access-control-allow-origin",
  "access-control-allow-methods",
  "access-control-allow-headers",
  "access-control-expose-headers",
  "access-control-max-age",
  "content-disposition",
  "link",
  "deprecation",
  "sunset",
];

function isEnabled(): boolean {
  if (process.env.API_RESPONSE_CACHE === "false") return false;
  return process.env.API_RESPONSE_CACHE === "true" || process.env.NODE_ENV === "production";
}

function isCacheablePath(url: string): boolean {
  const path = url.split("?")[0] ?? "/";
  if (
    path.startsWith("/api/admin") ||
    path.startsWith("/api/auth") ||
    path.startsWith("/api/ingest") ||
    path.startsWith("/api/img-proxy") ||
    path === "/api/health" ||
    path === "/api/mcp"
  ) {
    return false;
  }
  return true;
}

function parseSharedTtlMs(cacheControl: string, xAccelExpires: string | null, now: number): number {
  if (!cacheControl || /(?:^|,)\s*(?:private|no-store|no-cache)(?:,|$)/i.test(cacheControl)) return 0;
  if (!/(?:^|,)\s*public(?:,|$)/i.test(cacheControl)) return 0;
  const match = /(?:^|,)\s*s-maxage=(\d+)/i.exec(cacheControl);
  const sMaxAge = match ? Number(match[1]) : 0;
  if (!Number.isFinite(sMaxAge) || sMaxAge <= 0) return 0;
  let expiresAt = now + sMaxAge * 1000;
  if (xAccelExpires) {
    if (xAccelExpires === "0") return 0;
    if (xAccelExpires.startsWith("@")) {
      const deadline = Number(xAccelExpires.slice(1)) * 1000;
      if (Number.isFinite(deadline)) expiresAt = Math.min(expiresAt, deadline);
    }
  }
  return Math.max(0, expiresAt - now);
}

export function registerApiCache(app: FastifyInstance): void {
  if (!isEnabled()) return;

  const cache = new Map<string, CachedApiResponse>();
  let totalBytes = 0;
  const hitRequests = new WeakSet<FastifyRequest>();

  const evict = (key: string) => {
    const existing = cache.get(key);
    if (!existing) return;
    cache.delete(key);
    totalBytes -= existing.size;
  };

  const put = (key: string, entry: CachedApiResponse) => {
    evict(key);
    if (entry.size > MAX_ENTRY_BYTES) return;
    while (cache.size >= MAX_ENTRIES || totalBytes + entry.size > MAX_TOTAL_BYTES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      evict(oldest);
    }
    cache.set(key, entry);
    totalBytes += entry.size;
  };

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.method !== "GET" && req.method !== "HEAD") return;
    if (req.headers.authorization || req.headers["x-ingest-token"]) return;
    const key = req.raw.url ?? "/";
    if (!isCacheablePath(key)) return;

    const entry = cache.get(key);
    if (!entry) return;
    const now = Date.now();
    if (now >= entry.expiresAt) {
      evict(key);
      return;
    }

    // Touch LRU order.
    cache.delete(key);
    cache.set(key, entry);
    hitRequests.add(req);

    const remaining = Math.max(1, Math.floor((entry.expiresAt - now) / 1000));
    reply.header("X-Api-Cache", "HIT");
    reply.header("Cache-Control", entry.cacheControl.replace(/s-maxage=\d+/i, `s-maxage=${remaining}`));
    if (entry.etag) reply.header("ETag", entry.etag);
    if (entry.vary) reply.header("Vary", entry.vary);
    if (entry.xAccelExpires) reply.header("X-Accel-Expires", entry.xAccelExpires);
    for (const [k, v] of entry.extraHeaders) reply.header(k, v);

    if (entry.etag && etagMatches(req.headers["if-none-match"], entry.etag)) {
      return reply.code(304).send();
    }
    reply.header("Content-Type", entry.contentType);
    return reply.code(200).send(req.method === "HEAD" ? undefined : entry.body);
  });

  app.addHook("onSend", async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (hitRequests.has(req)) return payload;
    if (req.method !== "GET" || reply.statusCode !== 200) return payload;
    if (req.headers.authorization || req.headers["x-ingest-token"]) return payload;
    const key = req.raw.url ?? "/";
    if (!isCacheablePath(key)) return payload;
    if (reply.getHeader("set-cookie")) return payload;

    const cacheControl = String(reply.getHeader("cache-control") ?? "");
    const xAccel = reply.getHeader("x-accel-expires");
    const xAccelStr = xAccel !== undefined ? String(xAccel) : null;
    const now = Date.now();
    const ttlMs = parseSharedTtlMs(cacheControl, xAccelStr, now);
    if (ttlMs < 1000) return payload;

    let body: Buffer;
    if (typeof payload === "string") body = Buffer.from(payload);
    else if (Buffer.isBuffer(payload)) body = payload;
    else return payload;

    if (body.byteLength > MAX_ENTRY_BYTES) return payload;

    const extraHeaders: Array<[string, string]> = [];
    for (const name of COPY_HEADERS) {
      const val = reply.getHeader(name);
      if (val !== undefined) extraHeaders.push([name, String(val)]);
    }
    const contentType = String(reply.getHeader("content-type") ?? "application/json; charset=utf-8");
    const etagVal = reply.getHeader("etag");
    const varyVal = reply.getHeader("vary");

    put(key, {
      body,
      contentType,
      etag: etagVal !== undefined ? String(etagVal) : null,
      vary: varyVal !== undefined ? String(varyVal) : null,
      xAccelExpires: xAccelStr,
      cacheControl,
      extraHeaders,
      expiresAt: now + ttlMs,
      size: body.byteLength,
    });
    reply.header("X-Api-Cache", "MISS");
    return payload;
  });
}
