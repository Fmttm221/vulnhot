// 自建 SRC 的「深扫」：不只盯首页，还往下翻公告列表和公告正文，再把整段文字交给模型判断是否停运。
// 为什么需要：很多停运公告只出现在公告页（如 WiFi 万能钥匙 2026-09-28 那条），首页看不到。
import { sql } from "@aihot/backend/db";
import { judgePause } from "./judge.ts";

const UA = { "user-agent": "VulnHOTBot/1.0 (+https://vulnhot.com)" };
const HINT = /(公告|通知|动态|资讯|新闻|announcement|notice|news|bulletin)/i;
const TITLE_HINT = /(暂停|停止|停服|关闭|下线|终止|关停|暂缓)/;
/** 页面文字里连这些词都没有，就不必花一次模型调用：直接算「没停运」。 */
const STOP_HINT = /(暂停|停止|停服|关闭|下线|终止|关停|暂缓|不再接收)/;

function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function anchors(html: string, base: string): Array<{ href: string; text: string }> {
  const out: Array<{ href: string; text: string }> = [];
  const re = /<a[^>]+href="([^"#]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const raw = m[1] ?? "";
    const text = stripTags(m[2] ?? "").slice(0, 80);
    let href: string;
    try {
      href = new URL(raw, base).toString();
    } catch {
      continue;
    }
    if (!/^https?:/.test(href)) continue;
    out.push({ href, text });
  }
  return out;
}

async function page(url: string): Promise<{ final: string; html: string; text: string } | null> {
  try {
    const res = await fetch(url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) return null;
    const html = await res.text();
    return { final: res.url, html, text: stripTags(html) };
  } catch {
    return null;
  }
}

function sameSite(a: string, b: string): boolean {
  try {
    const ha = new URL(a).hostname.split(".").slice(-2).join(".");
    const hb = new URL(b).hostname.split(".").slice(-2).join(".");
    return ha === hb;
  } catch {
    return false;
  }
}

/** 抓一个站点：首页 + 最多 2 个公告列表 + 每个列表最多 2 篇公告正文。 */
async function gather(url: string): Promise<string> {
  const home = await page(url);
  if (!home) return "";
  const chunks: string[] = [home.text.slice(0, 2500)];
  const lists = anchors(home.html, home.final)
    .filter((a) => sameSite(a.href, home.final) && (HINT.test(a.text) || HINT.test(a.href)))
    .slice(0, 2);
  for (const l of lists) {
    const p = await page(l.href);
    if (!p) continue;
    chunks.push(`[${l.text}] ${p.text.slice(0, 1500)}`);
    const arts = anchors(p.html, p.final)
      .filter((a) => sameSite(a.href, p.final) && TITLE_HINT.test(a.text))
      .slice(0, 2);
    for (const a of arts) {
      const ap = await page(a.href);
      if (ap) chunks.push(`[${a.text}] ${ap.text.slice(0, 1200)}`);
    }
  }
  return chunks.join("\n").slice(0, 7000);
}

export async function deepScan(opts: { limit?: number; only?: string[] } = {}): Promise<{
  scanned: number;
  hit: number;
  closed: number;
  details: Array<{ name: string; url: string; paused: boolean | null; reason: string }>;
}> {
  const rows = await sql<{ id: number; name: string; url: string; status: string }[]>`
    SELECT id, name, url, status FROM src_projects
    WHERE source_key = 'self' AND status IN ('open', 'closed') AND url IS NOT NULL
      AND COALESCE(meta->>'manual', 'false') <> 'true'
    ORDER BY name
    ${opts.limit ? sql`LIMIT ${opts.limit}` : sql``}`;

  const targets = opts.only?.length ? rows.filter((r) => opts.only!.some((k) => r.name.includes(k) || r.url.includes(k))) : rows;
  const out = { scanned: 0, hit: 0, closed: 0, details: [] as Array<{ name: string; url: string; paused: boolean | null; reason: string }> };

  const queue = [...targets];
  const worker = async () => {
    for (;;) {
      const r = queue.shift();
      if (!r) return;
      const text = await gather(r.url);
      if (!text) continue;
      out.scanned += 1;
      if (!STOP_HINT.test(text)) {
        out.details.push({ name: r.name, url: r.url, paused: false, reason: "页面无停运字样" });
        continue;
      }
      await new Promise((r2) => setTimeout(r2, 500)); // 给网关留点间隔
      const v = await judgePause(r.name, r.url, text);
      const paused = v?.paused ?? null;
      out.details.push({ name: r.name, url: r.url, paused, reason: (v?.reason ?? "").slice(0, 160) });
      if (paused === true) {
        out.hit += 1;
        if (r.status !== "closed") {
          await sql`UPDATE src_projects SET status='closed', changed_at=now(), last_seen=now(),
                      meta=COALESCE(meta,'{}'::jsonb) || ${sql.json({ deepScanAt: new Date().toISOString(), deepReason: (v?.reason ?? "").slice(0, 200) })}
                    WHERE id = ${r.id}`;
          await sql`INSERT INTO src_events (project_id, kind, detail) VALUES (${r.id}, 'changed', ${sql.json({
            before: { name: r.name, status: r.status },
            after: { name: r.name, status: "closed" },
            by: "deep-scan",
          })})`;
          out.closed += 1;
        }
      }
    }
  };

  await Promise.all([worker(), worker()]);
  return out;
}
