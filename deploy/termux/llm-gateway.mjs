// 本机 LLM 网关：给发往模型服务的请求补上必需的头，并把并发和 429 挡住。
//
// 起因：opencode.ai 的 zen/go 网关要求 x-opencode-session，后端只发 content-type 和
// authorization（packages/backend/src/providers/llm.ts），所以在手机本地挡一层转发，不改后端代码。
// 顺带做两件事：限制同时向上的请求数、把 429/5xx 按退避重试，避免积压重试时把它们打成失败。
// 换回普通 OpenAI 兼容服务后，把 LLM_BASE_URL 指回服务商地址、sv down llm-gateway 即可。
import http from "node:http";
import { installDnsDispatcher } from "../../packages/backend/src/lib/dns-dispatcher.mjs";

installDnsDispatcher();

const UPSTREAM = (process.env.GATEWAY_UPSTREAM || "").replace(/\/+$/, "");
const PORT = Number(process.env.GATEWAY_PORT || 8099);
const HOST = process.env.GATEWAY_HOST || "127.0.0.1";
const EXTRA = JSON.parse(process.env.GATEWAY_HEADERS || "{}");
const TIMEOUT_MS = Number(process.env.GATEWAY_TIMEOUT_MS || 240_000);
const CONCURRENCY = Number(process.env.GATEWAY_CONCURRENCY || 2);
const RETRY_WAITS_MS = (process.env.GATEWAY_RETRY_WAITS_MS || "2000,7000").split(",").map(Number);
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

if (!UPSTREAM) {
  console.error(JSON.stringify({ level: "error", msg: "GATEWAY_UPSTREAM 未设置" }));
  process.exit(1);
}

let active = 0;
const waiting = [];
function acquire() {
  if (active < CONCURRENCY) { active++; return Promise.resolve(); }
  return new Promise((resolve) => waiting.push(resolve));
}
function release() {
  const next = waiting.shift();
  if (next) next(); else active--;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 只重试「上游确实没答上来」的情况；4xx 里的 400 之类原样交回给调用方。 */
async function forward(req, body) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (name === "host" || name === "connection" || name === "content-length" || name === "transfer-encoding") continue;
    headers[name] = value;
  }
  Object.assign(headers, EXTRA);
  const bodyless = req.method === "GET" || req.method === "HEAD";
  if (!bodyless) headers["content-length"] = String(body.length);

  for (let attempt = 0; ; attempt++) {
    const upstream = await fetch(UPSTREAM + (req.url ?? "/"), {
      method: req.method,
      headers,
      body: bodyless ? undefined : body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const payload = Buffer.from(await upstream.arrayBuffer());
    const retry = RETRY_STATUSES.has(upstream.status) && attempt < RETRY_WAITS_MS.length;
    if (!retry) return { status: upstream.status, type: upstream.headers.get("content-type") ?? "application/json", payload };
    console.log(JSON.stringify({ level: "warn", msg: "upstream retry", status: upstream.status, attempt, waitMs: RETRY_WAITS_MS[attempt] }));
    await sleep(RETRY_WAITS_MS[attempt]);
  }
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);

  await acquire();
  try {
    const answer = await forward(req, body);
    res.writeHead(answer.status, { "content-type": answer.type, "content-length": String(answer.payload.length) });
    res.end(answer.payload);
  } catch (error) {
    const payload = JSON.stringify({ error: { type: "gateway_error", message: String(error) } });
    res.writeHead(502, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
    res.end(payload);
  } finally {
    release();
  }
});

server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({ level: "info", msg: "llm gateway started", port: PORT, upstream: UPSTREAM, concurrency: CONCURRENCY }));
});
