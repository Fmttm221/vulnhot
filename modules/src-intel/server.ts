// 国内 SRC 上新监控的后端。
//
// 设计约束（开源）：采集全部走声明式适配器 ADAPTERS，代码里不放任何个人凭据、
// 不依赖某台机器的本地状态；需要登录的平台，Cookie 由部署者放进环境变量，
// 变量名写在适配器的 cookieEnv 上。没有 Cookie 时该适配器跳过并记原因，不影响其他源。
//
// 数据流：适配器 fetch → parse 成统一 Item → upsert src_projects → 与库里的对比
// 产生 src_events（new / changed / gone）→ 页面与 Agent 只读表，不在读者打开页面时联网。
import type { FastifyInstance } from "fastify";
import type { JSONValue } from "postgres";
import { defineServerModule } from "@aihot/backend/modules";
import { sql } from "@aihot/backend/db";
import { judgePause } from "./judge.ts";
import { scanSelf } from "./selfscan.ts";

const UA = "VulnHOTBot/1.0 (+https://vulnhot.com)";

export interface Item {
  id: string;
  name: string;
  url?: string;
  rewardMin?: number | null;
  rewardMax?: number | null;
  status?: string;
  /** 平台给的状态原文（如「收录中」「已关闭」），页面直接展示。 */
  statusText?: string;
  /** 平台侧情报：简介、变更时间、是否推荐、测试窗口等，原样存 meta。 */
  meta?: Record<string, unknown>;
}

interface Adapter {
  /** 稳定标识，存进 src_projects.source_key，改名会导致整批重记，不要随意改。 */
  key: string;
  platform: string;
  label: string;
  /** exclusive=专属SRC，crowdtest=众测，self=厂商自建SRC。 */
  kind: "exclusive" | "crowdtest" | "self";
  url: string;
  method?: "GET" | "POST";
  body?: Record<string, string>;
  headers?: Record<string, string>;
  /** 需要登录的平台：读这个环境变量当 Cookie；未设置则该源跳过。 */
  cookieEnv?: string;
  parse: (payload: unknown) => Item[];
  /** 列表接口拿不到的字段（例如「暂停中」只印在每个 SRC 页上），在 parse 之后补一次。 */
  enrich?: (items: Item[]) => Promise<Item[]>;
}

function num(v: unknown): number | null {
  const n = Number(String(v ?? "").trim());
  return Number.isFinite(n) ? n : null;
}

// ── 补天：只收专属 SRC。POST /Reward/corps 一次返回全量，不认分页参数。 ────────────────
const butianExclusive: Adapter = {
  key: "butian-exclusive",
  platform: "butian",
  label: "补天 · 专属SRC",
  kind: "exclusive",
  url: "https://www.butian.net/Reward/corps",
  method: "POST",
  body: { page: "1", limit: "500" },
  headers: {
    "x-requested-with": "XMLHttpRequest",
    referer: "https://www.butian.net/Reward/plan/2",
    "content-type": "application/x-www-form-urlencoded",
  },
  // 登录态会多返回几条（未登录 34 条、登录后 38 条：华住酒店/58到家等只对已登录白帽子可见）。
  // 开源部署不放凭据：没配这个变量就退回匿名抓取，少了这几条但不影响运行。
  cookieEnv: "SRC_COOKIE_BUTIAN",
  parse: (payload) => {
    const list = ((payload as any)?.data?.list ?? []) as any[];
    return list.map((it) => {
      const open = String(it.service_status ?? "1") === "1";
      return {
        id: String(it.company_id),
        name: String(it.company_name ?? "").trim(),
        url: `https://www.butian.net/Company/${it.company_id}`,
        rewardMin: num(it.min_reward),
        rewardMax: num(it.max_reward),
        status: open ? "open" : "closed",
        statusText: open ? "收录中" : "已关闭",
        meta: {
          introduce: it.introduce ?? null,
          changeTime: it.change_time ?? null,
          recommend: String(it.recommend ?? "0") === "1",
          testWindow: it.test_window ?? null,
        },
      };
    });
  },
};

// 其余平台按同样形状追加：先验证接口是否匿名可读，再写 parse；
// 需要登录的（如漏洞盒子的「我的项目」）填 cookieEnv: "SRC_COOKIE_VULBOX"。
// ── 漏洞盒子：企业 SRC 列表。48 个 SRC，列表接口不带「暂停中」，需要逐页看一眼。 ──────
const vulboxSrc: Adapter = {
  key: "vulbox-src",
  platform: "vulbox",
  label: "漏洞盒子 · 企业SRC",
  kind: "exclusive",
  url: "https://vapi.vulbox.com/web/project/enterprise/src?activity=0&order_by=normal&page=1&page_size=200",
  headers: { origin: "https://src.vulbox.com", referer: "https://src.vulbox.com/" },
  // 需要登录态：部署者把浏览器里的 cookie 放进 SRC_COOKIE_VULBOX；没配就跳过这个源。
  cookieEnv: "SRC_COOKIE_VULBOX",
  parse: (payload) => {
    const list = ((payload as any)?.data?.data ?? []) as any[];
    return list.map((it) => {
      const range = String(it.reward_range ?? "");
      const [lo, hi] = range.split("~");
      return {
        id: String(it.id),
        name: String(it.task_title ?? "").trim(),
        url: String(it.task_website || `https://${it.src_url}`),
        rewardMin: num(lo),
        rewardMax: num(hi),
        status: Number(it.status ?? it.task_status ?? 0) === 0 ? "open" : "closed",
        statusText: Number(it.status ?? it.task_status ?? 0) === 0 ? "收录中" : "暂停中",
        meta: {
          introduce: it.task_desc ?? null,
          difficulty: it.difficulty_name ?? null,
          hosted: "漏洞盒子",
          srcUrl: it.src_url ?? null,
          endTime: it.task_etime ?? null,
        },
      };
    });
  },
  // 状态完全以漏洞盒子列表接口的 task_status 为准（0=收录中，1=暂停）；
  // 不再逐个探测厂商官网——官网能打开不等于平台侧在收漏洞（亿咖通、星纪魅族就是反例）。
  enrich: async (items) => items.map((it) => ({
    ...it,
    meta: { ...(it.meta ?? {}), probeAt: new Date().toISOString(), statusSource: "vulbox-list" },
  })),
};

export const ADAPTERS: readonly Adapter[] = [butianExclusive, vulboxSrc];

async function fetchSource(a: Adapter): Promise<Item[]> {
  const headers: Record<string, string> = {
    "user-agent": UA,
    accept: "application/json, text/plain, */*",
    ...(a.headers ?? {}),
  };
  if (a.cookieEnv) {
    const cookie = process.env[a.cookieEnv];
    if (cookie) headers.cookie = cookie;
    else console.warn(`[src-intel] ${a.key}: 未配置 ${a.cookieEnv}，按匿名抓取（条数会少几条）`);
  }
  const res = await fetch(a.url, {
    method: a.method ?? "GET",
    headers,
    body: a.method === "POST" ? new URLSearchParams(a.body ?? {}).toString() : undefined,
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 401 || res.status === 403) throw new Error(`HTTP ${res.status}（可能需要更新 Cookie）`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("返回的不是 JSON（多半被引导到登录页或被风控拦截）");
  }
  const items = a.parse(payload);
  if (!items.length) throw new Error("解析到 0 条（接口结构可能变了）");
  return items;
}

/** 同步一个适配器：upsert 项目、记录新增与变化、标记本次未见到的为 gone。 */
export async function syncAdapter(a: Adapter): Promise<{ source: string; total: number; added: number; changed: number; gone: number }> {
  let items = await fetchSource(a);
  if (a.enrich) items = await a.enrich(items);
  let added = 0;
  let changed = 0;

  for (const it of items) {
    const [prev] = await sql<{ id: number; name: string; reward_min: number | null; reward_max: number | null; status: string; meta: Record<string, unknown> | null }[]>`
      SELECT id, name, reward_min, reward_max, status, meta FROM src_projects
      WHERE source_key = ${a.key} AND external_id = ${it.id}`;
    if (!prev) {
      const [row] = await sql<{ id: number }[]>`
        INSERT INTO src_projects (source_key, external_id, name, url, reward_min, reward_max, status, meta, last_seen)
        VALUES (${a.key}, ${it.id}, ${it.name}, ${it.url ?? null}, ${it.rewardMin ?? null}, ${it.rewardMax ?? null}, ${it.status ?? "open"}, ${sql.json((it.meta ?? {}) as JSONValue)}, now())
        ON CONFLICT (source_key, external_id) DO UPDATE SET last_seen = now()
        RETURNING id`;
      await sql`INSERT INTO src_events (project_id, kind, detail) VALUES (${row.id}, 'new', ${sql.json({ name: it.name, reward: [it.rewardMin ?? null, it.rewardMax ?? null] })})`;
      added += 1;
      continue;
    }
    // 规则（用户口径）：当天 9:00 / 15:00 任一次查到「开启」即保持收录中；两次都查到暂停才算暂停。
    if (a.key === "vulbox-src") {
      const pm = (prev.meta as any) ?? {};
      const today = new Date().toISOString().slice(0, 10);
      const apiOpen = (it.status ?? "open") === "open";
      if (apiOpen) {
        it.status = "open";
        it.meta = { ...(it.meta ?? {}), pausedToday: false, lastOpenDay: today,
                    lastOpenAt: new Date().toISOString() };
      } else {
        const openToday = pm.lastOpenDay === today;
        it.status = openToday ? "open" : "closed";
        it.meta = { ...(it.meta ?? {}), pausedToday: !openToday, lastOpenDay: pm.lastOpenDay ?? null,
                    lastOpenAt: pm.lastOpenAt ?? null };
      }
    }

    const differs =
      prev.name !== it.name ||
      (a.key !== "vulbox-src" && prev.status !== (it.status ?? "open")) ||
      Number(prev.reward_min ?? 0) !== Number(it.rewardMin ?? 0) ||
      Number(prev.reward_max ?? 0) !== Number(it.rewardMax ?? 0);
    await sql`UPDATE src_projects SET name = ${it.name}, url = ${it.url ?? null},
                reward_min = ${it.rewardMin ?? null}, reward_max = ${it.rewardMax ?? null},
                status = ${it.status ?? "open"}, meta = ${sql.json((it.meta ?? {}) as JSONValue)}, last_seen = now(),
                changed_at = CASE WHEN ${differs} THEN now() ELSE changed_at END
              WHERE id = ${prev.id}`;
    // 盒子项目每天开关，这类抖动不算「变化」，不写事件
    if (differs && a.key !== "vulbox-src") {
      await sql`INSERT INTO src_events (project_id, kind, detail) VALUES (${prev.id}, 'changed', ${sql.json({
        before: { name: prev.name, status: prev.status, reward: [prev.reward_min, prev.reward_max] },
        after: { name: it.name, status: it.status ?? "open", reward: [it.rewardMin ?? null, it.rewardMax ?? null] },
      })})`;
      changed += 1;
    }
  }

  const ids = items.map((i) => i.id);
  const goneRows = await sql<{ id: number }[]>`
    UPDATE src_projects SET status = 'gone', changed_at = now()
    WHERE source_key = ${a.key} AND status <> 'gone' AND NOT (external_id = ANY(${sql.array(ids)}))
    RETURNING id`;
  for (const g of goneRows) {
    await sql`INSERT INTO src_events (project_id, kind, detail) VALUES (${g.id}, 'gone', '{}'::jsonb)`;
  }
  return { source: a.key, total: items.length, added, changed, gone: goneRows.length };
}

/** 同步全部启用的适配器；单个源失败不影响其他源。 */
export async function syncAll(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const a of ADAPTERS) {
    try {
      out[a.key] = await syncAdapter(a);
    } catch (err) {
      out[a.key] = { error: (err as Error).message };
    }
  }
  return out;
}

export const srcIntelServer = defineServerModule({
  name: "src-intel",
  schedules: [
    // 补天：专属 SRC 变动慢，每天 09:05 扫一次就够。
    { name: "src-intel.sync.butian", cron: "0 12 * * *", missed: "skip", run: async () => ({ butian: await syncAdapter(butianExclusive) }) },
    // 漏洞盒子：项目早上开、中午可能就关，只在 09:00 和 15:00 两个点各看一次；
    // 任一时刻开着就算收录中（syncAdapter 里「只升不降」），晚上开关不管。
    { name: "src-intel.sync.vulbox", cron: "0 9,15 * * *", missed: "skip", run: async () => ({ vulbox: await syncAdapter(vulboxSrc) }) },
    // 自建 SRC：凌晨 0 点复检 + 发现（品牌池每天轮 20 个）
    { name: "src-intel.self.scan", cron: "0 0 * * *", missed: "skip", run: async () => scanSelf() },
  ],
  http: (app: FastifyInstance) => {
    // 手工触发一次同步（运维用）：带 x-ingest-token 头，值取自 INGEST_TOKEN。
    app.post("/api/site/src-intel/sync", async (req, reply) => {
      const token = process.env.INGEST_TOKEN;
      if (!token || req.headers["x-ingest-token"] !== token) {
        reply.code(403);
        return { error: "forbidden" };
      }
      return await syncAll();
    });

    app.get("/api/site/src-intel/projects", async (req, reply) => {
      const q = req.query as { kind?: string; since?: string };
      const rows = await sql`
        SELECT p.id, p.source_key, p.external_id, p.name, p.url, p.reward_min, p.reward_max,
               p.status, p.meta, p.first_seen, p.last_seen, p.changed_at,
               (p.first_seen > now() - interval '7 days') AS is_new
        FROM src_projects p
        WHERE (${q.kind ?? null}::text IS NULL OR p.source_key LIKE ${"%" + (q.kind ?? "") + "%"})
        ORDER BY p.first_seen DESC
        LIMIT 300`;
      reply.header("cache-control", "public, s-maxage=300, stale-while-revalidate=900");
      return { count: (rows as unknown[]).length, items: rows };
    });

    app.get("/api/site/src-intel/events", async (_req, reply) => {
      const rows = await sql`
        SELECT e.id, e.kind, e.detail, e.created_at, p.name, p.source_key, p.url
        FROM src_events e JOIN src_projects p ON p.id = e.project_id
        ORDER BY e.created_at DESC LIMIT 100`;
      reply.header("cache-control", "public, s-maxage=120");
      return { items: rows };
    });
  },
});
