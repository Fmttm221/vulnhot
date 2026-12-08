// Production web server: built client assets, the shared redirect table and SSR. Api-owned paths are
// proxied to the api process, so one port serves the whole site; a reverse proxy in front may also send
// them to the api directly.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import { createRequestListener } from "@react-router/node";
import type { ServerBuild } from "react-router";
import { isApiOwned, resolveRedirect } from "@aihot/contracts/http-policy";
import { BROWSER_MAX_SECONDS } from "./app/lib/api.server.ts";
import { proxyToApi } from "./app/lib/api-proxy.server.ts";
import { logError } from "./app/lib/errors.server.ts";

const PORT = Number(process.env.WEB_PORT || 3000);
const HOST = process.env.WEB_HOST || "127.0.0.1";
/**
 * Whether a reverse proxy in front (Caddy, nginx) records the visitor in X-Forwarded-For. Without one
 * the header is never believed: a visitor could name any address and slip past the api's per-visitor
 * limits (sign-in attempts, feedback).
 */
const TRUST_PROXY = process.env.TRUST_PROXY === "true";
const CLIENT_DIR = path.resolve(import.meta.dirname, "build/client");

/**
 * 站点的响应头策略，每个响应都带上（页面、静态文件、接口代理、重定向）。
 *
 * - CSP：脚本只能来自本站或内联（页头那两段首帧前执行的主题脚本是内联的）；样式同理（Tailwind 与
 *   额外配色用内联 style）；图片允许任意 https 源（正文插图与图片代理）；不允许被任何站点嵌入。
 * - HSTS 只在站点以 https 提供服务时发送：现在是 http（手机 + 隧道还没上），提前发会把浏览器钉死
 *   在一个它服不了的协议上。
 */
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "media-src 'self' https:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; "),
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "geolocation=(), microphone=(), camera=(), payment=(), usb=(), interest-cohort=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  ...(process.env.SITE_URL?.startsWith("https://")
    ? { "Strict-Transport-Security": "max-age=31536000; includeSubDomains" }
    : {}),
};

function applySecurityHeaders(res: import("node:http").ServerResponse): void {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
}

const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".map": "application/json",
};

// A file URL, not a path: on Windows import() reads "C:\..." as a URL with the scheme "c:".
const build: ServerBuild = await import(pathToFileURL(path.resolve(import.meta.dirname, "build/server/index.js")).href);
// Keep an empty result for pages without a loader. A tab opened before a page lost its loader still asks
// for that result, and its router rejects a missing one before React's release recovery can run; an empty
// one reaches the component instead. The client manifest declares no loader, so current documents make no
// such request. A tab updates only when its reader reloads it, so no date says when the last old one is
// gone: remove this once such requests stop arriving.
const routes = Object.fromEntries(Object.entries(build.routes).map(([id, route]) => [id,
  route?.module.default && !route.module.loader ? { ...route, module: { ...route.module, loader: () => null } } : route,
]));
const ssr = createRequestListener({ build: { ...build, routes }, mode: "production" });

class BadRequest extends Error {}

/** Hashed build assets are immutable; anything else from the client build gets a short cache. */
async function serveStatic(pathname: string, res: import("node:http").ServerResponse): Promise<boolean> {
  if (pathname.includes("..") || pathname.endsWith("/")) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    throw new BadRequest("malformed percent-encoding");
  }
  const file = path.join(CLIENT_DIR, decoded);
  if (!file.startsWith(CLIENT_DIR)) return false;
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;
  const immutable = pathname.startsWith("/assets/");
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
    "Content-Length": info.size,
    "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  createReadStream(file).pipe(res);
  return true;
}

// One bad request must never take the process down: answer it and keep serving.
const server = createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    const bad = error instanceof BadRequest || error instanceof URIError;
    if (!bad) logError(error, { msg: "web request failed", method: req.method, path: (req.url ?? "").split("?")[0]!.slice(0, 200) });
    if (res.headersSent) return res.destroy();
    res.writeHead(bad ? 400 : 500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(bad ? "Bad request" : "Internal error");
  });
});

const PAGE_CACHE_ENABLED =
  process.env.WEB_PAGE_CACHE !== "false" &&
  (process.env.WEB_PAGE_CACHE === "true" || process.env.NODE_ENV === "production");
const PAGE_CACHE_MAX_ENTRIES = 160;
const PAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const PAGE_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;

interface PageCacheEntry {
  contentType: string;
  xAccelExpires: string;
  expiresAt: number;
  ttlMs: number;
  etag: string;
  raw: Buffer;
  gzip: Buffer | null;
  br: Buffer | null;
  sizeBytes: number;
}

const pageCache = new Map<string, PageCacheEntry>();
let pageCacheBytes = 0;
const pageInFlight = new Map<string, Promise<PageCacheEntry | null>>();
const pageRefreshing = new Set<string>();
let boundPort = PORT;

function evictPageCache(key: string): void {
  const existing = pageCache.get(key);
  if (!existing) return;
  pageCache.delete(key);
  pageCacheBytes -= existing.sizeBytes;
}

function putPageCache(key: string, entry: PageCacheEntry): void {
  evictPageCache(key);
  if (entry.sizeBytes > PAGE_CACHE_MAX_BYTES / 2) return;
  while (pageCache.size >= PAGE_CACHE_MAX_ENTRIES || pageCacheBytes + entry.sizeBytes > PAGE_CACHE_MAX_BYTES) {
    const oldest = pageCache.keys().next().value;
    if (oldest === undefined) break;
    evictPageCache(oldest);
  }
  pageCache.set(key, entry);
  pageCacheBytes += entry.sizeBytes;
}

function etagMatchesHeader(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  const strip = (tag: string) => tag.trim().replace(/^W\//, "");
  return raw.split(",").some((tag) => tag.trim() === "*" || strip(tag) === strip(etag));
}

function triggerBackgroundRefresh(cacheKey: string): void {
  if (pageRefreshing.has(cacheKey) || !boundPort) return;
  pageRefreshing.add(cacheKey);
  fetch(`http://127.0.0.1:${boundPort}${cacheKey}`, {
    headers: { "x-cache-refresh": "1" },
    signal: AbortSignal.timeout(10_000),
  })
    .then((r) => r.arrayBuffer())
    .catch(() => {})
    .finally(() => {
      pageRefreshing.delete(cacheKey);
    });
}

function sendCachedPage(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  cacheKey: string,
  entry: PageCacheEntry,
): boolean {
  const now = Date.now();
  const seconds = Math.floor((entry.expiresAt - now) / 1000);
  if (seconds <= 0) {
    evictPageCache(cacheKey);
    return false;
  }
  // Touch LRU order.
  pageCache.delete(cacheKey);
  pageCache.set(cacheKey, entry);

  // Proactively refresh in the background once 75% of TTL has elapsed.
  if (entry.expiresAt - now < entry.ttlMs * 0.25) triggerBackgroundRefresh(cacheKey);

  res.setHeader("Date", new Date(now).toUTCString());
  res.setHeader("ETag", entry.etag);
  res.setHeader("Vary", "Accept-Encoding");
  res.setHeader("X-Page-Cache", "HIT");
  res.setHeader("X-Accel-Expires", entry.xAccelExpires);
  res.setHeader(
    "Cache-Control",
    `public, max-age=${Math.min(seconds, BROWSER_MAX_SECONDS)}, s-maxage=${seconds}, must-revalidate`,
  );

  if (etagMatchesHeader(req.headers["if-none-match"], entry.etag)) {
    res.writeHead(304);
    res.end();
    return true;
  }

  const accept = String(req.headers["accept-encoding"] ?? "");
  let body = entry.raw;
  let encoding: string | null = null;
  if (entry.br && /\bbr\b/i.test(accept)) {
    body = entry.br;
    encoding = "br";
  } else if (entry.gzip && /\bgzip\b/i.test(accept)) {
    body = entry.gzip;
    encoding = "gzip";
  }

  const headers: Record<string, string | number> = {
    "Content-Type": entry.contentType,
    "Content-Length": body.byteLength,
  };
  if (encoding) headers["Content-Encoding"] = encoding;
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}

/**
 * The one writer of page response headers: a route only says how long shared caches may keep it (cachedPage, edgeTtl).
 * Public navigation returns all matched loaders, so `_routes` never changes a cached answer.
 */
function pageResponse(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  capture?: { key: string; finish: (entry: PageCacheEntry | null) => void },
) {
  const target = req.url ?? "/";
  // An origin-form target is a path even when it starts with //, not a new URL authority.
  const url = new URL(target.startsWith("/") ? `http://web.local${target}` : target, "http://web.local");
  const pathname = decodeURIComponent(url.pathname).replace(/\.data$/, "");
  const publicRead = (req.method === "GET" || req.method === "HEAD") && !/^\/admin(?:\/|$)/i.test(pathname);
  if (publicRead && url.pathname.endsWith(".data")) {
    url.searchParams.delete("_routes");
    req.url = url.pathname + url.search;
  }

  let cacheMeta: { contentType: string; xAccelExpires: string; expiresAt: number; ttlMs: number } | null = null;
  const chunks: Buffer[] = [];
  let collectedBytes = 0;
  let overflowed = false;
  let finished = false;
  const doneCapture = (entry: PageCacheEntry | null) => {
    if (finished || !capture) return;
    finished = true;
    capture.finish(entry);
  };

  // React Router uses the same route headers for HTML and single-fetch data. Apply the final
  // status here: a route's successful cache policy must never cache its error or action result.
  const writeHead = res.writeHead.bind(res);
  res.writeHead = ((status: number, messageOrHeaders?: string | import("node:http").OutgoingHttpHeaders, headers?: import("node:http").OutgoingHttpHeaders) => {
    const outgoing = typeof messageOrHeaders === "string" ? headers : messageOrHeaders;
    for (const [name, value] of Object.entries(outgoing ?? {})) if (value !== undefined) res.setHeader(name, value);
    // Download managers can treat prefetched .data with the unknown text/x-script type as a file.
    // Turbo-stream is text decoded from the response body; its client does not depend on the MIME.
    if (url.pathname.endsWith(".data") && res.getHeader("Content-Type") === "text/x-script") {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
    }
    const cc = String(res.getHeader("Cache-Control") ?? "");
    if (!publicRead || status !== 200 || res.hasHeader("Set-Cookie") || !cc || /(?:private|no-store)/i.test(cc)) {
      res.removeHeader("Expires");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("X-Accel-Expires", "0");
    } else {
      const now = new Date();
      const nowSeconds = Math.floor(now.getTime() / 1000);
      const sharedSeconds = Number(cc.match(/(?:^|,)\s*s-maxage=(\d+)/i)?.[1] ?? 0);
      const expires = String(res.getHeader("X-Accel-Expires") ?? `@${nowSeconds + sharedSeconds}`);
      // A sibling loader may have delayed this response after the selected loader set its TTL.
      const seconds = /(?:^|,)\s*no-cache(?:,|$)/i.test(cc) || expires === "0" ? 0
        : Math.max(0, Math.min(sharedSeconds, Number(expires.slice(1)) - nowSeconds));
      res.setHeader("Date", now.toUTCString());
      res.setHeader("X-Accel-Expires", seconds > 0 ? expires : "0");
      // Reuse intent-prefetched data in the browser within the same shared-cache deadline (capped).
      // Never serve it beyond that deadline, including while revalidating or on an error.
      res.setHeader("Cache-Control", seconds > 0
        ? `public, max-age=${Math.min(seconds, BROWSER_MAX_SECONDS)}, s-maxage=${seconds}, must-revalidate`
        : "no-cache");
      if (capture && seconds > 0 && req.method === "GET") {
        const deadlineSec = expires.startsWith("@") ? Number(expires.slice(1)) : nowSeconds + seconds;
        cacheMeta = {
          contentType: String(res.getHeader("Content-Type") ?? "text/html; charset=utf-8"),
          xAccelExpires: expires,
          expiresAt: deadlineSec * 1000,
          ttlMs: seconds * 1000,
        };
        res.setHeader("X-Page-Cache", "MISS");
      }
    }
    return typeof messageOrHeaders === "string" ? writeHead(status, messageOrHeaders) : writeHead(status);
  }) as typeof res.writeHead;

  if (capture) {
    const collect = (chunk: unknown, encoding?: unknown) => {
      if (!cacheMeta || overflowed || chunk == null || typeof chunk === "function") return;
      const buf = typeof chunk === "string"
        ? Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8")
        : Buffer.isBuffer(chunk)
          ? chunk
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : null;
      if (!buf) return;
      collectedBytes += buf.byteLength;
      if (collectedBytes > PAGE_CACHE_MAX_ENTRY_BYTES) {
        overflowed = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    };
    const origWrite = res.write.bind(res);
    res.write = ((...args: unknown[]) => {
      collect(args[0], args[1]);
      return Reflect.apply(origWrite, res, args);
    }) as typeof res.write;

    const origEnd = res.end.bind(res);
    res.end = ((...args: unknown[]) => {
      collect(args[0], args[1]);
      if (cacheMeta && !overflowed && chunks.length > 0) {
        const raw = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
        const canCompress = raw.byteLength >= 1024;
        const gzip = canCompress ? gzipSync(raw, { level: 5 }) : null;
        const br = canCompress ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }) : null;
        const entry: PageCacheEntry = {
          contentType: cacheMeta.contentType,
          xAccelExpires: cacheMeta.xAccelExpires,
          expiresAt: cacheMeta.expiresAt,
          ttlMs: cacheMeta.ttlMs,
          etag: `W/"pg-${createHash("sha256").update(raw).digest("hex").slice(0, 16)}"`,
          raw,
          gzip,
          br,
          sizeBytes: raw.byteLength + (gzip?.byteLength ?? 0) + (br?.byteLength ?? 0),
        };
        putPageCache(capture.key, entry);
        doneCapture(entry);
      } else {
        doneCapture(null);
      }
      return Reflect.apply(origEnd, res, args);
    }) as typeof res.end;

    res.once("close", () => doneCapture(null));
  }
}

function canonicalPublicKey(rawUrl: string): string | null {
  const url = new URL(rawUrl.startsWith("/") ? `http://web.local${rawUrl}` : rawUrl, "http://web.local");
  const pathname = decodeURIComponent(url.pathname).replace(/\.data$/, "");
  if (/^\/admin(?:\/|$)/i.test(pathname)) return null;
  if (url.pathname.endsWith(".data")) url.searchParams.delete("_routes");
  return url.pathname + url.search;
}

async function handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  applySecurityHeaders(res);
  const raw = req.url ?? "/";
  const qi = raw.indexOf("?");
  const pathname = qi >= 0 ? raw.slice(0, qi) : raw;
  const search = qi >= 0 ? raw.slice(qi) : "";

  const decision = resolveRedirect(pathname, search);
  if (decision) {
    for (const [k, v] of Object.entries(decision.headers)) res.setHeader(k, v);
    if (decision.location) res.setHeader("Location", decision.location);
    res.statusCode = decision.status;
    return res.end(decision.location ? undefined : decision.status === 410 ? "Gone" : "Not found");
  }

  if (isApiOwned(pathname)) {
    // The visitor's address, decided here: the one the trusted proxy saw (the last X-Forwarded-For
    // entry), or this connection's own. Both headers carry only that.
    const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",").map((v) => v.trim()).filter(Boolean);
    const client = TRUST_PROXY && forwarded.length ? forwarded[forwarded.length - 1]! : (req.socket.remoteAddress ?? "");
    return proxyToApi(req, res, { "x-forwarded-for": client, "x-real-ip": client });
  }

  if ((req.method === "GET" || req.method === "HEAD") && pathname.includes(".") && (await serveStatic(pathname, res))) return;

  if (PAGE_CACHE_ENABLED && (req.method === "GET" || req.method === "HEAD")) {
    const cacheKey = canonicalPublicKey(raw);
    if (cacheKey) {
      const addr = req.socket.remoteAddress ?? "";
      const isRefresh = req.headers["x-cache-refresh"] === "1" && (addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1");
      if (!isRefresh) {
        const hit = pageCache.get(cacheKey);
        if (hit && sendCachedPage(req, res, cacheKey, hit)) return;

        const pending = pageInFlight.get(cacheKey);
        if (pending) {
          const entry = await pending;
          if (entry && sendCachedPage(req, res, cacheKey, entry)) return;
        }
      }

      if (req.method === "GET") {
        let resolveFlight!: (entry: PageCacheEntry | null) => void;
        const flight = new Promise<PageCacheEntry | null>((resolve) => { resolveFlight = resolve; });
        if (!isRefresh) pageInFlight.set(cacheKey, flight);
        const finish = (entry: PageCacheEntry | null) => {
          if (!isRefresh && pageInFlight.get(cacheKey) === flight) pageInFlight.delete(cacheKey);
          resolveFlight(entry);
        };
        pageResponse(req, res, { key: cacheKey, finish });
        try {
          return await ssr(req, res);
        } catch (error) {
          finish(null);
          throw error;
        }
      }
    }
  }

  pageResponse(req, res);
  return ssr(req, res);
}

process.on("unhandledRejection", (reason) => {
  logError(reason, { msg: "unhandled rejection" });
});

server.keepAliveTimeout = 65_000;
server.listen(PORT, HOST, () => {
  const port = (server.address() as import("node:net").AddressInfo).port;
  boundPort = port;
  // An ephemeral local site learns its canonical origin only after the listener owns the port.
  if (process.env.SITE_URL) {
    const site = new URL(process.env.SITE_URL);
    if (site.port === "0") { site.port = String(port); process.env.SITE_URL = site.origin; }
  }
  console.log(JSON.stringify({ level: "info", msg: "web started", port, pid: process.pid }));
});

const shutdown = () => server.close(() => process.exit(0));
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
