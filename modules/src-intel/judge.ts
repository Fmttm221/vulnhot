// SRC 情报的「判定层」：把原来靠正则拍脑袋的地方交给站点自己的模型。
// 与主编排（packages/backend/src/editorial/*）同一套约定：chatJson + 结构化 schema + temperature 0。
// 不做每日预算上限——判定错一条的代价（漏一个 SRC / 误关一个在开的 SRC）比几厘钱贵得多。
import { z } from "zod";
import { beijingDate } from "@aihot/contracts/time";
import { chatJson } from "@aihot/backend/providers/llm";

/** 只把可见文字交给模型：去掉 script/style/标签，压缩空白。 */
function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const MODEL = "default";
const PROMPT_VERSION = "src-intel/v1";

function truthy(v: boolean | string | undefined): boolean | null {
  if (v === true) return true;
  if (v === false) return false;
  if (typeof v !== "string") return null;
  const t = v.trim().toLowerCase();
  if (["yes", "true", "是", "暂停", "paused", "stopped", "closed"].includes(t)) return true;
  if (["no", "false", "否", "open", "running", "active"].includes(t)) return false;
  return null;
}

const PauseSchema = z.object({
  paused: z.union([z.boolean(), z.string()]).optional(),
  scope: z.string().max(120).optional(),
  reason: z.string().max(240).optional(),
});

/** 这个 SRC 当前是否停止接收漏洞。返回 null 表示判定失败（调用方自行降级）。 */
export async function judgePause(
  name: string,
  url: string,
  text: string,
): Promise<{ paused: boolean | null; scope: string; reason: string } | null> {
  try {
    const res = await chatJson({
      model: MODEL,
      purpose: "src-intel.pause",
      subject: `src:${url}`,
      promptVersion: PROMPT_VERSION,
      system: `你是漏洞赏金平台的情报分析员。用户给你一个安全应急响应中心（SRC）页面上的文字。
判断该 SRC **当前**是否停止接收漏洞。
只有明确表示暂停接收、停止运营、关停，且**当前仍处于暂停期**，才算 paused=true。
必须先把公告里的日期区间和"今天"比较：区间已经结束（例如"8月14日到8月31日维护"而今天是 11 月）→ 一律 false。
以下都不算：暂停某一条业务线/某个域名、临时维护若干天且已结束、停止收录低危、停止接收某一类漏洞、协议里的"停止使用"。
看不出当前状态时 paused 给 "unsure"。`,
      user: `今天：${beijingDate(new Date())}\nSRC：${name}\nURL：${url}\n页面文字（截断）：\n${htmlToText(text).slice(0, 4000)}`,
      schema: PauseSchema,
      temperature: 0,
      maxTokens: 900,
      timeoutMs: 90_000,
    });
    return {
      paused: truthy(res.data.paused),
      scope: res.data.scope ?? "",
      reason: res.data.reason ?? "",
    };
  } catch (e) {
    // 网关忙的时候会超时：隔 3 秒重试一次，仍失败才放弃
    try {
      await new Promise((r) => setTimeout(r, 3000));
      const res = await chatJson({
        model: MODEL, purpose: "src-intel.pause", subject: `src:${url}`, promptVersion: PROMPT_VERSION,
        system: `你是漏洞赏金平台的情报分析员。判断该 SRC 当前是否停止接收漏洞。只输出 JSON：{"paused": true|false|"unsure", "reason": "简短理由"}`,
        user: `SRC：${name}\nURL：${url}\n页面文字：\n${htmlToText(text).slice(0, 4000)}`,
        schema: PauseSchema, temperature: 0, maxTokens: 900, timeoutMs: 90_000,
      });
      return { paused: truthy(res.data.paused), scope: res.data.scope ?? "", reason: res.data.reason ?? "" };
    } catch (e2) {
      console.error("[src-intel] judgePause failed twice:", (e2 as Error)?.message);
      return null;
    }
  }
}

const SrcSchema = z.object({
  is_src: z.union([z.boolean(), z.string()]).optional(),
  vendor: z.string().max(60).optional(),
  industry: z.string().max(24).optional(),
  reason: z.string().max(240).optional(),
});

/** 一个子域页面是不是厂商的安全应急响应中心；顺手让模型给出厂商名和行业。 */
export async function judgeSrc(
  host: string,
  text: string,
): Promise<{ isSrc: boolean | null; vendor: string; industry: string; reason: string } | null> {
  try {
    const res = await chatJson({
      model: MODEL,
      purpose: "src-intel.issrc",
      subject: `host:${host}`,
      promptVersion: PROMPT_VERSION,
      system: `你在判断一个网页是不是「企业安全应急响应中心（SRC / PSIRT / 漏洞收集平台）」。看标题和正文即可。
是：页面在收集安全漏洞、公布漏洞奖励计划、说明测试范围/提交方式。
不是：企业官网首页、产品介绍、招聘页、登录页、404、纯营销页。
industry 从这些里选一个：内容/社交、电商/本地生活、出行/旅游/汽车、金融/支付、硬件/制造、企业服务/SaaS、安全、物流/供应链、招聘/房产/生活服务、教育、游戏、医疗/健康、能源/电力、电信/运营商、其他。
vendor 写成品牌简称（如「追觅科技」），不要带「安全应急响应中心」。`,
      user: `域名：${host}\n页面文字（截断）：\n${htmlToText(text).slice(0, 4000)}`,
      schema: SrcSchema,
      temperature: 0,
      maxTokens: 900,
      timeoutMs: 90_000,
    });
    return {
      isSrc: truthy(res.data.is_src),
      vendor: (res.data.vendor ?? "").trim(),
      industry: (res.data.industry ?? "").trim(),
      reason: res.data.reason ?? "",
    };
  } catch (e) {
    console.error("[src-intel] judgeSrc failed:", (e as Error)?.message);
    return null;
  }
}
