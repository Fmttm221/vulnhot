// /src-intel：国内 SRC 情报。按平台分成小模块（最近新增 / 补天专属 / 漏洞盒子 / 自建SRC），
// 用 ?tab= 切换（SSR，不依赖前端 JS），避免一个长列表要滑很久。点条目一律新开标签页。
import { Link, useLoaderData } from "react-router";
import { apiGet, cachedPage, pageHeaders } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import { PhoneBar } from "@aihot/web/components/shell/PhoneBar";
import type { Screen } from "@aihot/web/components/shell/screens";

export const handle: Screen = { tab: "me", name: "SRC 情报" };
export { pageHeaders as headers };

interface Project {
  id: number;
  source_key: string;
  external_id: string;
  name: string;
  url: string | null;
  reward_min: number | null;
  reward_max: number | null;
  status: string;
  first_seen: string;
  is_new: boolean;
}

interface EventRow {
  id: number;
  kind: string;
  created_at: string;
  name: string;
  source_key: string;
  url: string | null;
}

const TABS = [
  { key: "new", label: "最近新增", source: null },
  { key: "butian", label: "补天专属", source: "butian-exclusive" },
  { key: "box", label: "漏洞盒子", source: "box" },
  { key: "self", label: "自建 SRC", source: "self" },
] as const;

const SOURCE_LABEL: Record<string, string> = {
  "butian-exclusive": "补天 · 专属SRC",
  box: "漏洞盒子",
  self: "厂商自建 SRC",
};

export async function loader({ request }: { request: Request }) {
  const tab = new URL(request.url).searchParams.get("tab") ?? "new";
  const projects = await apiGet<{ count: number; items: Project[] }>("/api/site/src-intel/projects", { signal: request.signal })
    .catch(() => ({ count: 0, items: [] as Project[] }));
  const events = await apiGet<{ items: EventRow[] }>("/api/site/src-intel/events", { signal: request.signal })
    .catch(() => ({ items: [] as EventRow[] }));
  return cachedPage(120, { tab, projects, events });
}

export function meta() {
  return pageMeta({
    title: "国内 SRC 情报",
    description: "补天专属SRC、漏洞盒子、厂商自建SRC 的项目清单与新增记录，每天同步。",
    path: "/src-intel",
  });
}

function reward(p: Project): string | null {
  if (p.reward_min == null && p.reward_max == null) return null;
  const f = (n: number | null) => (n == null ? "?" : String(Math.round(n)));
  return `¥${f(p.reward_min)}–${f(p.reward_max)}`;
}

function sourceOf(p: Project): string {
  return SOURCE_LABEL[p.source_key] ?? p.source_key;
}

export default function SrcIntel() {
  const { tab, projects, events } = useLoaderData<typeof loader>();
  const all = (projects.items ?? []).filter((p) => p.status !== "closed");

  const tabItems = (key: string): Project[] => {
    if (key === "new") return all.filter((p) => p.is_new);
    const t = TABS.find((x) => x.key === key);
    if (!t || !t.source) return [];
    return all.filter((p) => p.source_key === t.source);
  };

  const counts: Record<string, number> = {};
  for (const t of TABS) counts[t.key] = tabItems(t.key).length;

  const items = tabItems(tab);
  const active = TABS.find((t) => t.key === tab) ?? TABS[0];

  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] pb-24">
      <PhoneBar title="SRC 情报" />
      <header className="pt-3">
        <h1 className="text-[24px] font-bold leading-snug text-ink">国内 SRC 情报</h1>
        <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-3">
          共 {all.length} 个项目。补天专属 SRC 每天 09:05 自动同步，自建 SRC 由发现器补充。
        </p>
      </header>

      <nav className="mt-4 flex gap-1.5 overflow-x-auto pb-1">
        {TABS.map((t) => {
          const on = t.key === tab;
          return (
            <Link
              key={t.key}
              to={`/src-intel?tab=${t.key}`}
              preventScrollReset
              className={
                "shrink-0 rounded-full px-3 py-1.5 text-[13px] " +
                (on ? "bg-ink text-bg font-medium" : "bg-line text-ink-2")
              }
            >
              {t.label}
              <span className={"ml-1 text-[11.5px] " + (on ? "text-bg/70" : "text-ink-3")}>{counts[t.key]}</span>
            </Link>
          );
        })}
      </nav>

      <section className="mt-4">
        {items.length === 0 ? (
          <p className="mt-6 text-[13px] text-ink-3">
            {active.key === "box" ? "漏洞盒子还没接入采集。" : "这个模块暂时没有内容。"}
          </p>
        ) : (
          <ul className="divide-y divide-line">
            {items.map((p) => {
              const rw = reward(p);
              return (
                <li key={`${p.source_key}-${p.external_id}`} className="py-3">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0">
                      <a
                        href={p.url ?? "#"}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[14px] font-medium text-ink hover:underline"
                      >
                        {p.name}
                      </a>
                      {p.status === "suspect" && (
                        <span className="ml-1.5 rounded bg-line px-1 py-0.5 text-[10.5px] text-ink-3">疑似</span>
                      )}
                      {p.is_new && tab === "new" && (
                        <span className="ml-1.5 rounded bg-ink px-1 py-0.5 text-[10.5px] text-bg">新</span>
                      )}
                    </span>
                    {rw && <span className="shrink-0 text-[12px] text-ink-3">{rw}</span>}
                  </div>
                  <div className="mt-0.5 text-[12px] text-ink-3">
                    {sourceOf(p)} · 收录 {new Date(p.first_seen).toLocaleDateString("zh-CN")}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {tab === "new" && (
        <section className="mt-8">
          <h2 className="text-[15px] font-semibold text-ink">变更记录</h2>
          {events.items.length === 0 ? (
            <p className="mt-2 text-[13px] text-ink-3">还没有记录。</p>
          ) : (
            <ul className="mt-2 divide-y divide-line">
              {events.items.slice(0, 20).map((e) => (
                <li key={e.id} className="py-2 text-[13px] text-ink-2">
                  <span className="mr-2 text-[11px] uppercase tracking-wide text-ink-3">{e.kind}</span>
                  {e.url ? (
                    <a href={e.url} target="_blank" rel="noopener noreferrer" className="hover:underline">
                      {e.name}
                    </a>
                  ) : (
                    e.name
                  )}
                  <span className="text-ink-3"> · {new Date(e.created_at).toLocaleString("zh-CN")}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
