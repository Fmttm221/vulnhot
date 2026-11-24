// 自建 SRC 的每日巡检（凌晨 0 点跑）：
//  1) 复检：把库里每个自建入口再抓一遍，公告/首页出现「暂停中/暂停接收」就置为已关闭，恢复就翻回收录中；
//  2) 发现：每天轮一批品牌词，探 security./src./psirt. 子域，撞到新的 SRC 就入库。
// 开源考虑：品牌表写在代码里，不依赖任何个人凭据；抓不到的站点只是跳过，不影响其他条目。
import { z } from "zod";
import { sql } from "@aihot/backend/db";
import { chatJson } from "@aihot/backend/providers/llm";

const UA = { "user-agent": "VulnHOTBot/1.0 (+https://vulnhot.com)" };
// 强信号才自动关停；「暂停XX业务」「维护暂停」这类只记提示，不动状态
const PAUSE = /(暂停中|暂停接收安全漏洞|暂停收录|暂停收取漏洞报告|暂停接收漏洞报告|暂停运营|停止运营|停服公告)/;
const PAUSE_HINT = /(暂停|停止接收|停服|终止)/;
const SRCKEY = /(安全应急响应中心|安全响应中心|漏洞响应中心|提交漏洞|SRC|PSIRT)/i;
const SUBS = ["security", "src", "psirt", "sec"];

/** 品牌词表：每天轮 20 个，避免一次发太多请求。 */
const BRANDS: Array<[string, string]> = [
  ["科沃斯", "ecovacs.com"], ["石头科技", "roborock.com"], ["追觅科技", "dreame.tech"],
  ["云鲸智能", "narwal.com"], ["九号公司", "ninebot.com"], ["安克创新", "anker.com"],
  ["影石Insta360", "insta360.com"], ["传音控股", "transsion.com"], ["一加", "oneplus.com"],
  ["realme", "realme.com"], ["格力", "gree.com"], ["海尔", "haier.com"], ["海信", "hisense.com"],
  ["TCL", "tcl.com"], ["创维", "skyworth.com"], ["苏泊尔", "supor.com"], ["九阳", "joyoung.com"],
  ["方太", "fotile.com"], ["老板电器", "robam.com"], ["长城汽车", "gwm.com.cn"],
  ["长安汽车", "changan.com.cn"], ["奇瑞", "chery.cn"], ["零跑汽车", "leapmotor.com"],
  ["哪吒汽车", "hozonauto.com"], ["岚图", "voyah.com.cn"], ["阿维塔", "avatr.com"],
  ["极星", "polestar.cn"], ["领克", "lynkco.com"], ["问界", "aitoauto.com"],
  ["广汽", "gac.com.cn"], ["上汽", "saicmotor.com"], ["小牛电动", "niu.com"], ["雅迪", "yadea.com"],
  ["蜜雪冰城", "mxbc.com"], ["瑞幸", "luckincoffee.com"], ["海底捞", "haidilao.com"],
  ["喜茶", "heytea.com"], ["安踏", "anta.com"], ["李宁", "lining.com"], ["波司登", "bosideng.com"],
  ["中通", "zto.com"], ["圆通", "yto.net.cn"], ["韵达", "yundaex.com"], ["申通", "sto.cn"],
  ["德邦", "deppon.com"], ["极兔", "jtexpress.com"], ["福昕", "foxitsoftware.com"],
  ["长亭科技", "chaitin.cn"], ["梆梆安全", "bangcle.com"], ["默安科技", "moresec.cn"],
  ["迅雷", "xunlei.com"], ["斗鱼", "douyu.com"], ["虎牙", "huya.com"], ["爱奇艺", "iqiyi.com"],
  ["汽车之家", "autohome.com.cn"], ["瓜子二手车", "guazi.com"], ["理想汽车", "lixiang.com"],
  ["蔚来", "nio.com"], ["小鹏汽车", "xiaopeng.com"], ["赛力斯", "seres.cn"],
];

/** 粗分类，和 bin/src_industry.py 保持同样的口径。 */
const INDUSTRY: Array<[string, RegExp]> = [
  ["出行/旅游/汽车", /汽车|出行|旅游|航空|车|蔚来|小鹏|理想|赛力斯|极氪|比亚迪|吉利|长城|长安|奇瑞|零跑|哪吒|岚图|领克|问界|途虎/],
  ["安全", /360|奇安信|安恒|启明|绿盟|深信服|长亭|梆梆|默安|安全狗|天融信/],
  ["金融/支付", /银行|证券|基金|保险|支付|金融|宜信|度小满|平安|蚂蚁|乐信|众安/],
  ["硬件/制造", /华为|小米|OPPO|vivo|荣耀|魅族|联想|中兴|TCL|海信|海尔|美的|格力|大疆|科沃斯|石头|追觅|云鲸|安克|影石|传音|一加|realme|九号|萤石|海康|大华|宇视/],
  ["物流/供应链", /顺丰|中通|圆通|申通|韵达|德邦|菜鸟|极兔|物流|快递/],
  ["内容/社交", /微博|知乎|豆瓣|B站|快手|抖音|字节|爱奇艺|优酷|斗鱼|虎牙|酷狗|迅雷|腾讯|阿里|百度|网易/],
  ["电商/本地生活", /淘宝|天猫|京东|拼多多|唯品会|苏宁|美团|饿了么|58同城|小红书|瑞幸|海底捞|蜜雪|喜茶/],
];

function industryOf(name: string, domain: string): string {
  const t = `${name} ${domain}`;
  for (const [label, re] of INDUSTRY) if (re.test(t)) return label;
  return "其他";
}

async function get(url: string, ms = 12_000): Promise<{ status: number; body: string } | null> {
  try {
    const res = await fetch(url, { headers: UA, redirect: "follow", signal: AbortSignal.timeout(ms) });
    const body = await res.text();
    return { status: res.status, body };
  } catch {
    return null;
  }
}

/** 复检：状态翻转写事件；抓不到（超时/5xx）保持原状态，避免误判成关闭。 */

/** 关键词命不准的时候交给模型判：只回答「是否暂停接收漏洞」。 */
// 模型可能答 true/false，也可能答 "yes"/"暂停"，都用宽松 schema 接住再归一化
const PauseSchema = z.object({
  paused: z.union([z.boolean(), z.string()]).optional(),
  is_paused: z.union([z.boolean(), z.string()]).optional(),
  answer: z.union([z.boolean(), z.string()]).optional(),
  reason: z.string().max(300).optional(),
}).partial();

function normalizeVerdict(v: boolean | string): "yes" | "no" | "unsure" {
  if (v === true) return "yes";
  if (v === false) return "no";
  const t = String(v).trim().toLowerCase();
  if (["yes", "true", "是", "暂停", "paused", "stopped"].includes(t)) return "yes";
  if (["no", "false", "否", "没暂停", "running", "active"].includes(t)) return "no";
  return "unsure";
}

const PAUSE_SYSTEM = `你是漏洞赏金平台的情报分析员。用户给你一个安全应急响应中心（SRC）页面上的文字片段。判断该 SRC **当前**是否「暂停/停止接收漏洞」。
只有明确表示暂停接收、停止运营、关停，才算 yes。
以下都不算：暂停某一条业务线/某个域名、临时维护若干天、停止收录低危、停止接收某类漏洞、协议里的"停止使用"。
信息不足或看不出当前状态，给 unsure。`;

/** 页面文字里挑一段最有信息量的片段交给模型，别把整页塞进去。 */
function pauseSnippet(text: string): string {
  const m = PAUSE_HINT.exec(text);
  if (!m) return text.slice(0, 1500);
  const start = Math.max(0, m.index - 400);
  return text.slice(start, m.index + 900);
}

async function llmPaused(name: string, url: string, text: string): Promise<{ paused: string; reason: string }> {
  try {
    // 站点模型注册表里只有 "default"（读 LLM_MODEL 环境变量），别再传具体模型名
    const model = "default";
    const res = await chatJson({
      model,
      purpose: "src-intel.pause",
      subject: url,
      promptVersion: "v1",
      system: PAUSE_SYSTEM,
      user: `SRC：${name}\nURL：${url}\n页面文字：\n${pauseSnippet(text)}`,
      schema: PauseSchema,
      temperature: 0,
      maxTokens: 900,
      timeoutMs: 30_000,
    });
    const d = res.data as { paused?: boolean | string; is_paused?: boolean | string; answer?: boolean | string; reason?: string };
    const raw = d.paused ?? d.is_paused ?? d.answer;
    return { paused: raw === undefined ? "unsure" : normalizeVerdict(raw), reason: d.reason ?? "" };
  } catch (e) {
    console.error("[selfscan] llm error:", (e as Error)?.message);
    return { paused: "unsure", reason: "llm-error" };
  }
}

async function recheck(): Promise<{ checked: number; closed: number; reopened: number }> {
  const rows = await sql<{ id: number; external_id: string; name: string; url: string | null; status: string }[]>`
    SELECT id, external_id, name, url, status FROM src_projects
    WHERE source_key = 'self' AND status IN ('open', 'closed') AND url IS NOT NULL
      AND COALESCE(meta->>'manual', 'false') <> 'true'
    ORDER BY last_seen ASC NULLS FIRST LIMIT 60`;
  let closed = 0;
  let reopened = 0;
  let llmUsed = 0;
  const LLM_BUDGET = 8; // 一次巡检最多问 8 次模型，防止页面大面积改版时刷爆额度
  for (const r of rows) {
    const res = await get(r.url!);
    if (!res || res.status >= 500) continue;
    const text = res.body.slice(0, 80_000);
    let paused = PAUSE.test(text);
    let hint = !paused && PAUSE_HINT.test(text);
    let verdict = "";
    // 关键词只给出「可疑」时，交给模型确认；确认是暂停才关停
    if (!paused && hint && llmUsed < LLM_BUDGET) {
      llmUsed += 1;
      const v = await llmPaused(r.name, r.url!, text);
      verdict = `${v.paused}:${v.reason}`.slice(0, 160);
      if (v.paused === "yes") {
        paused = true;
        hint = false;
      } else if (v.paused === "no") {
        hint = false;
      }
    }
    // 只自动关停，不自动恢复：页面抓不到停运公告不代表又开了，恢复要靠人工
    const next = paused ? "closed" : r.status;
    if (next === r.status) {
      await sql`UPDATE src_projects SET last_seen = now(), meta = COALESCE(meta,'{}'::jsonb) || ${sql.json({ probeAt: new Date().toISOString(), ...(hint ? { pauseHint: true } : {}), ...(verdict ? { llmVerdict: verdict } : {}) })} WHERE id = ${r.id}`;
      continue;
    }
    await sql`UPDATE src_projects SET status = ${next}, last_seen = now(),
                 changed_at = now(), meta = COALESCE(meta,'{}'::jsonb) || ${sql.json({ probeAt: new Date().toISOString(), ...(hint ? { pauseHint: true } : {}), ...(verdict ? { llmVerdict: verdict } : {}) })}
               WHERE id = ${r.id}`;
    await sql`INSERT INTO src_events (project_id, kind, detail) VALUES (${r.id}, 'changed', ${sql.json({
      before: { name: r.name, status: r.status },
      after: { name: r.name, status: next },
    })})`;
    if (next === "closed") closed += 1;
    else reopened += 1;
  }
  return { checked: rows.length, closed, reopened, llmCalls: llmUsed };
}

/** 发现：按天轮换取一批品牌，探子域，命中即入库。 */
async function discover(): Promise<{ probed: number; added: number }> {
  const day = Math.floor(Date.now() / 86_400_000);
  const slice = BRANDS.slice((day * 20) % BRANDS.length).concat(BRANDS).slice(0, 20);
  let added = 0;
  for (const [name, domain] of slice) {
    const exists = await sql<{ id: number }[]>`
      SELECT id FROM src_projects WHERE source_key = 'self' AND external_id LIKE ${"%" + domain} LIMIT 1`;
    if (exists.length) continue;
    for (const sub of SUBS) {
      const url = `https://${sub}.${domain}/`;
      const res = await get(url, 8_000);
      if (!res || res.status >= 400) continue;
      const head = res.body.slice(0, 60_000);
      if (!(SRCKEY.test(head) || PAUSE.test(head))) continue;
      const [row] = await sql<{ id: number }[]>`
        INSERT INTO src_projects (source_key, external_id, name, url, status, meta, first_seen, last_seen)
        VALUES ('self', ${`${sub}.${domain}`}, ${`${name}安全应急响应中心`}, ${url}, 'open',
                ${sql.json({ origin: "self-scan", industry: industryOf(name, domain), probeAt: new Date().toISOString() })},
                now(), now())
        ON CONFLICT (source_key, external_id) DO UPDATE SET last_seen = now()
        RETURNING id`;
      await sql`INSERT INTO src_events (project_id, kind, detail) VALUES (${row.id}, 'new', ${sql.json({ name: `${name}安全应急响应中心`, url, origin: "self-scan" })})`;
      added += 1;
      break;
    }
  }
  return { probed: slice.length, added };
}

export async function scanSelf(): Promise<{ recheck: unknown; discover: unknown }> {
  const recheckRes = await recheck();
  const discoverRes = await discover();
  return { recheck: recheckRes, discover: discoverRes };
}
