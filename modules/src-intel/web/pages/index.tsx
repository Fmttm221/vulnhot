// /src-intel：国内 SRC 情报。按平台分标签（最新变化 / 补天专属 / 漏洞盒子 / 自建 SRC），
// ?tab= 切页、?q= 站内搜；补天条目直接展示平台侧情报（收录中/已关闭、简介、变更时间），
// 不显示「收录时间」这种对判断没用的字段。所有外链新开标签页。
import { Fragment } from "react";
import { Link, useLoaderData } from "react-router";
import { apiGet, cachedPage, pageHeaders } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import { PhoneBar } from "@aihot/web/components/shell/PhoneBar";
import type { Screen } from "@aihot/web/components/shell/screens";

export const handle: Screen = { tab: "me", name: "SRC 情报" };
export { pageHeaders as headers };

interface ProjectMeta {
  introduce?: string | null;
  changeTime?: string | null;
  recommend?: boolean;
  testWindow?: { status?: string; enabled?: number; start?: string; end?: string } | null;
  hosted?: string | null;
  pausedToday?: boolean;
  lastOpenAt?: string | null;
  origin?: string | null;
  title?: string | null;
}

interface Project {
  id: number;
  source_key: string;
  external_id: string;
  name: string;
  url: string | null;
  reward_min: number | null;
  reward_max: number | null;
  status: string;
  meta: ProjectMeta | null;
  first_seen: string;
  changed_at: string | null;
  is_new: boolean;
}

interface EventRow {
  id: number;
  kind: string;
  detail: {
    name?: string;
    reward?: [number | null, number | null];
    before?: { name?: string; status?: string; reward?: [number | null, number | null] };
    after?: { name?: string; status?: string; reward?: [number | null, number | null] };
  } | null;
  created_at: string;
  name: string;
  source_key: string;
  url: string | null;
}

const TABS = [
  { key: "changes", label: "最新变化", source: null },
  { key: "butian", label: "补天专属", source: "butian-exclusive" },
  { key: "box", label: "漏洞盒子", source: "vulbox-src" },
  { key: "self", label: "自建 SRC", source: "self" },
] as const;

const SOURCE_LABEL: Record<string, string> = {
  "butian-exclusive": "补天",
  "vulbox-src": "漏洞盒子",
  self: "自建 SRC",
};

export async function loader({ request }: { request: Request }) {
  const url = new URL(request.url);
  const tab = url.searchParams.get("tab") ?? "changes";
  const q = (url.searchParams.get("q") ?? "").trim();
  const ind = (url.searchParams.get("ind") ?? "").trim();
  const projects = await apiGet<{ count: number; items: Project[] }>("/api/site/src-intel/projects", { signal: request.signal })
    .catch(() => ({ count: 0, items: [] as Project[] }));
  const events = await apiGet<{ items: EventRow[] }>("/api/site/src-intel/events", { signal: request.signal })
    .catch(() => ({ items: [] as EventRow[] }));
  return cachedPage(120, { tab, q, ind, projects, events });
}

export function meta() {
  return pageMeta({
    title: "国内 SRC 情报",
    description: "补天专属SRC、漏洞盒子、厂商自建SRC 的项目清单、收录状态与最新变化。",
    path: "/src-intel",
  });
}

function rewardText(min: number | null, max: number | null): string | null {
  if (min == null && max == null) return null;
  const f = (n: number | null) => (n == null ? "?" : String(Math.round(n)));
  return `¥${f(min)}–${f(max)}`;
}

/** 0=收录中 1=待确认 2=连不上 3=已关闭：越小越靠前 */
function rank(p: Project): number {
  if (p.status === "open") return 0;
  if (p.status === "suspect") return 1;
  if (p.status === "unknown") return 2;
  return 3;
}

/** 活跃度：平台侧最近更新时间 > 我们自己检测到的变更时间 > 首次收录时间 */
function activity(p: Project): string {
  return (p.meta?.changeTime ?? p.meta?.lastOpenAt ?? p.changed_at ?? p.first_seen ?? "").replace(" ", "T");
}

function statusText(p: Project): string {
  if (p.status === "closed") return "已关闭";
  if (p.status === "gone") return "已下架";
  if (p.status === "suspect") return "待确认";
  if (p.status === "unknown") return "连不上";
  return "收录中";
}

function statusClass(p: Project): string {
  if (p.status === "open") return "bg-ink text-bg";
  if (p.status === "closed" || p.status === "gone") return "bg-line text-ink-3";
  return "bg-line text-ink-2";
}

const KIND_LABEL: Record<string, string> = { new: "新增", gone: "下线", changed: "变更" };

function changeSummary(e: EventRow): string {
  const d = e.detail;
  if (!d) return "";
  if (e.kind === "changed" && d.before && d.after) {
    const bits: string[] = [];
    if (d.before.status !== d.after.status) {
      const zn = (s?: string) => (s === "open" ? "收录中" : s === "closed" ? "已关闭" : s === "gone" ? "已下架" : (s ?? ""));
      bits.push(`状态 ${zn(d.before.status)} → ${zn(d.after.status)}`);
    }
    const b = d.before.reward ?? [null, null];
    const a = d.after.reward ?? [null, null];
    if (b[0] !== a[0] || b[1] !== a[1]) bits.push(`赏金 ${rewardText(b[0], b[1]) ?? "—"} → ${rewardText(a[0], a[1]) ?? "—"}`);
    if (d.before.name && d.after.name && d.before.name !== d.after.name) bits.push(`改名 ${d.before.name} → ${d.after.name}`);
    return bits.join("；");
  }
  if (e.kind === "new" && d.reward) return `赏金 ${rewardText(d.reward[0], d.reward[1]) ?? "—"}`;
  return "";
}

function fmtTime(iso: string): string {
  const d = new Date(iso);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export default function SrcIntel() {
  const { tab, q, ind, projects, events } = useLoaderData<typeof loader>();
  // duplicate = 同一厂商也在托管平台上；按用户规则「以托管平台为准」，自建这条不再展示
  const all = (projects.items ?? []).filter((p) => p.status !== "duplicate");

  const visible = all.filter((p) => p.status !== "gone");
  const byTab = (key: string): Project[] => {
    const t = TABS.find((x) => x.key === key);
    if (!t || !t.source) return [];
    // 已关停的也留着（网易这类可能哪天复活），只是排到后面并用「已关闭」标注
    // 活跃度排序：收录中按平台/自身最近更新时间倒序，待确认次之，连不上再次之，已关闭垫底
    return visible.filter((p) => p.source_key === t.source).slice().sort((a, b) => rank(a) - rank(b) || activity(b).localeCompare(activity(a)));
  };
  const match = (p: Project) => !q || p.name.toLowerCase().includes(q.toLowerCase()) || (p.meta?.introduce ?? "").toLowerCase().includes(q.toLowerCase());

  const counts: Record<string, number> = { changes: Math.min(events.items.length, 20) };
  for (const t of TABS) if (t.source) counts[t.key] = byTab(t.key).length;

  const active = TABS.find((t) => t.key === tab) ?? TABS[0];
  const raw = active.source ? byTab(active.key).filter(match) : [];
  const selfAll = active.key === "self" ? raw : [];
  // 行业做成子模块：算每个行业的条数，点哪个就看哪个
  const indCounts = new Map<string, number>();
  for (const p of selfAll) {
    const k = p.meta?.industry ?? "其他";
    indCounts.set(k, (indCounts.get(k) ?? 0) + 1);
  }
  const industries = [...indCounts.entries()].sort((a, b) => b[1] - a[1]);
  const items = active.key === "self" && ind ? selfAll.filter((p) => (p.meta?.industry ?? "其他") === ind) : selfAll;
  const evs = events.items.filter((e) => !q || e.name.toLowerCase().includes(q.toLowerCase()));
  const closedCount = byTab("butian").filter((p) => p.status === "closed").length;

  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] pb-24">
      <PhoneBar title="SRC 情报" />
      <header className="pt-3">
        <h1 className="text-[24px] font-bold leading-snug text-ink">国内 SRC 情报</h1>
        <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-3">
          补天专属 {byTab("butian").length} 个（{closedCount} 个已关闭）· 自建 {byTab("self").length} 个（{byTab("self").filter((p) => p.status === "closed").length} 个已关停）· 每天 09:05 自动同步
        </p>
      </header>

      <nav className="mt-4 flex gap-1.5 overflow-x-auto pb-1">
        {TABS.map((t) => {
          const on = t.key === tab;
          return (
            <Link
              key={t.key}
              to={`/src-intel?tab=${t.key}${q ? `&q=${encodeURIComponent(q)}` : ""}`}
              preventScrollReset
              className={
                "shrink-0 rounded-full px-3 py-1.5 text-[13px] " + (on ? "bg-ink text-bg font-medium" : "bg-line text-ink-2")
              }
            >
              {t.label}
              <span className={"ml-1 text-[11.5px] " + (on ? "text-bg/70" : "text-ink-3")}>{counts[t.key] ?? 0}</span>
            </Link>
          );
        })}
      </nav>

      {active.key === "self" && (
        <nav className="mt-2 flex gap-1.5 overflow-x-auto pb-1">
          {[{ name: "", n: selfAll.length }, ...industries.map(([name, n]) => ({ name, n }))].map((it) => {
            const on = (ind || "") === it.name;
            return (
              <Link
                key={it.name || "all"}
                to={`/src-intel?tab=self${it.name ? `&ind=${encodeURIComponent(it.name)}` : ""}${q ? `&q=${encodeURIComponent(q)}` : ""}`}
                preventScrollReset
                className={
                  "shrink-0 rounded-full border px-2.5 py-1 text-[12px] " +
                  (on ? "border-ink bg-ink text-bg" : "border-line text-ink-2")
                }
              >
                {it.name || "全部"}
                <span className={"ml-1 text-[11px] " + (on ? "text-bg/70" : "text-ink-3")}>{it.n}</span>
              </Link>
            );
          })}
        </nav>
      )}

      {active.key !== "changes" && (
        <form action="/src-intel" method="get" className="mt-3 flex gap-2">
          <input type="hidden" name="tab" value={tab} />
          {ind && <input type="hidden" name="ind" value={ind} />}
          <input
            type="search"
            name="q"
            defaultValue={q}
            placeholder={`在${active.label}里搜公司名`}
            className="min-w-0 flex-1 rounded-lg border border-line bg-bg px-3 py-2 text-[13.5px] text-ink placeholder:text-ink-3"
          />
          <button type="submit" className="shrink-0 rounded-lg bg-ink px-3 py-2 text-[13px] text-bg">
            搜索
          </button>
        </form>
      )}

      <section className="mt-4">
        {active.key === "changes" ? (
          evs.length === 0 ? (
            <p className="mt-6 text-[13px] text-ink-3">还没有变化记录。每次同步会把新增、下线、状态或赏金变动记在这里。</p>
          ) : (
            <ul className="divide-y divide-line">
              {evs.slice(0, 20).map((e) => {
                const summary = changeSummary(e);
                return (
                  <li key={e.id} className="py-3">
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0">
                        <span className="mr-1.5 rounded bg-line px-1 py-0.5 text-[10.5px] text-ink-2">{KIND_LABEL[e.kind] ?? e.kind}</span>
                        <a href={e.url ?? "#"} target="_blank" rel="noopener noreferrer" className="text-[14px] font-medium text-ink hover:underline">
                          {e.name}
                        </a>
                      </span>
                      <span className="shrink-0 text-[11.5px] text-ink-3">{fmtTime(e.created_at)}</span>
                    </div>
                    <div className="mt-0.5 text-[12px] text-ink-3">
                      {SOURCE_LABEL[e.source_key] ?? e.source_key}
                      {summary ? ` · ${summary}` : ""}
                    </div>
                  </li>
                );
              })}
            </ul>
          )
        ) : items.length === 0 ? (
          <p className="mt-6 text-[13px] text-ink-3">
            {active.key === "box" ? "漏洞盒子还没接入采集。" : q ? `没搜到「${q}」。` : "这个模块暂时没有内容。"}
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {items.map((p, i) => {
              const rw = rewardText(p.reward_min, p.reward_max);
              const intro = p.meta?.introduce ?? "";
              return (
                <Fragment key={`${p.source_key}-${p.external_id}`}>
                <li className="py-3">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0">
                      <a href={p.url ?? "#"} target="_blank" rel="noopener noreferrer" className="text-[14px] font-medium text-ink hover:underline">
                        {p.name}
                      </a>
                      <span className={"ml-1.5 rounded px-1 py-0.5 text-[10.5px] " + statusClass(p)}>{statusText(p)}</span>
                    </span>
                    {rw && <span className="shrink-0 text-[12px] text-ink-3">{rw}</span>}
                  </div>
                  {intro && <p className="mt-1 line-clamp-2 text-[12.5px] leading-relaxed text-ink-2">{intro}</p>}
                  {p.meta?.changeTime && (
                    <div className="mt-0.5 text-[11.5px] text-ink-3">平台更新于 {p.meta.changeTime}</div>
                  )}
                </li>
                </Fragment>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
