// /src-intel：国内 SRC 上新监控。数据由模块每天同步进库（补天专属SRC + 自建SRC 发现结果），
// 页面只读接口，不在读者打开页面时联网。
import { useLoaderData } from "react-router";
import { apiGet, cachedPage, pageHeaders } from "@aihot/web/lib/api.server";
import { pageMeta } from "@aihot/web/lib/seo";
import { PhoneBar } from "@aihot/web/components/shell/PhoneBar";
import type { Screen } from "@aihot/web/components/shell/screens";
import { Link } from "react-router";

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

const SOURCE_LABEL: Record<string, string> = {
  "butian-exclusive": "补天 · 专属SRC",
  "self": "厂商自建 SRC",
};

export async function loader({ request }: { request: Request }) {
  const projects = await apiGet<{ count: number; items: Project[] }>("/api/site/src-intel/projects", { signal: request.signal })
    .catch(() => ({ count: 0, items: [] as Project[] }));
  const events = await apiGet<{ items: EventRow[] }>("/api/site/src-intel/events", { signal: request.signal })
    .catch(() => ({ items: [] as EventRow[] }));
  return cachedPage(120, { projects, events });
}

export function meta() {
  return pageMeta({
    title: "国内 SRC 上新监控",
    description: "补天专属SRC 与厂商自建SRC 的项目清单与新增记录，每天同步一次。",
    path: "/src-intel",
  });
}

function reward(p: Project): string {
  if (p.reward_min == null && p.reward_max == null) return "—";
  const f = (n: number | null) => (n == null ? "?" : String(Math.round(n)));
  return `¥${f(p.reward_min)}–${f(p.reward_max)}`;
}

export default function SrcIntel() {
  const { projects, events } = useLoaderData<typeof loader>();
  const items = projects.items ?? [];
  const fresh = items.filter((p) => p.is_new);
  const groups = new Map<string, Project[]>();
  for (const p of items) {
    const k = p.source_key;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(p);
  }

  return (
    <div className="mx-auto max-w-[var(--page-max-reading)] pb-24">
      <PhoneBar title="SRC 情报" />
      <header className="pt-3">
        <h1 className="text-[24px] font-bold leading-snug text-ink">国内 SRC 上新监控</h1>
        <p className="mt-1.5 text-[13.5px] leading-relaxed text-ink-3">
          共 {items.length} 个项目：补天专属 SRC {items.filter((p) => p.source_key === "butian-exclusive").length} 个，厂商自建 {items.filter((p) => p.source_key === "self").length} 个。补天每天 09:05 自动同步，自建 SRC 由发现器补充。
        </p>
      </header>

      {fresh.length > 0 && (
        <section className="mt-6">
          <h2 className="text-[15px] font-semibold text-ink">最近新增</h2>
          <ul className="mt-2 divide-y divide-line">
            {fresh.slice(0, 20).map((p) => (
              <li key={`${p.source_key}-${p.external_id}`} className="py-2.5">
                <div className="flex items-baseline justify-between gap-3">
                  <Link to={p.url ?? "#"} className="text-[14px] font-medium text-ink hover:underline">
                    {p.name}
                  </Link>
                  {reward(p) !== "—" && <span className="shrink-0 text-[12px] text-ink-3">{reward(p)}</span>}
                </div>
                <div className="mt-0.5 text-[12px] text-ink-3">
                  {SOURCE_LABEL[p.source_key] ?? p.source_key} · {new Date(p.first_seen).toLocaleDateString("zh-CN")}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {[...groups.entries()].map(([key, list]) => (
        <section key={key} className="mt-8">
          <h2 className="text-[15px] font-semibold text-ink">
            {SOURCE_LABEL[key] ?? key}<span className="ml-1.5 text-[12px] font-normal text-ink-3">{list.length}</span>
          </h2>
          <ul className="mt-2 divide-y divide-line">
            {list.map((p) => (
              <li key={p.id} className="flex items-baseline justify-between gap-3 py-2">
                <span className="min-w-0">
                  <Link to={p.url ?? "#"} className="text-[13.5px] text-ink hover:underline">
                    {p.name}
                  </Link>
                  {p.status === "suspect" && (
                    <span className="ml-1.5 rounded bg-line px-1 py-0.5 text-[10.5px] text-ink-3">疑似</span>
                  )}
                </span>
                {reward(p) !== "—" && <span className="shrink-0 text-[12px] text-ink-3">{reward(p)}</span>}
              </li>
            ))}
          </ul>
        </section>
      ))}

      <section className="mt-8">
        <h2 className="text-[15px] font-semibold text-ink">变更记录</h2>
        {events.items.length === 0 ? (
          <p className="mt-2 text-[13px] text-ink-3">还没有记录。</p>
        ) : (
          <ul className="mt-2 divide-y divide-line">
            {events.items.slice(0, 30).map((e) => (
              <li key={e.id} className="py-2 text-[13px] text-ink-2">
                <span className="mr-2 text-[11px] uppercase tracking-wide text-ink-3">{e.kind}</span>
                {e.name} · {SOURCE_LABEL[e.source_key] ?? e.source_key} · {new Date(e.created_at).toLocaleString("zh-CN")}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
