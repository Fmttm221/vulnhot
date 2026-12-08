// PoC 索引的同步（modules/vuln-pocs）：把 pocindex 的公开索引（无需 key、无速率限制）拉下来，
// 写进我们自己的两张表。索引里的 CVSS/EPSS/KEV 不在这里落地——那三样由 vuln-signals 自己抓、
// 自己在文章页展示，两处各存一份迟早对不上。
import { guardedFetch } from "@aihot/backend/lib/http-fetch";
import { sql } from "@aihot/backend/db";

const BASE = "https://pocindex.io";
/** 整份清单传 10 MB、解开约 50 MB；仓库元数据传 0.5 MB、解开约 1.5 MB。 */
const LIST_BYTES = 96 * 1024 * 1024;
const META_BYTES = 16 * 1024 * 1024;

/** 一条 CVE 下的利用条目分这几类，页面按这个顺序列。 */
export const KINDS = ["poc", "nuclei", "msf", "edb", "vulhub", "collections"] as const;
export type Kind = (typeof KINDS)[number];

/** 索引里一条 CVE 的形状（只列我们用得到的字段）。 */
interface IndexEntry {
  cve?: string;
  desc?: string;
  published?: string;
  modified?: string;
  poc?: string[];
  nuclei?: string[];
  msf?: string[];
  edb?: string[];
  vulhub?: string[];
  collections?: string[];
}

/** 仓库键（小写 owner/repo）→ [星数, 最后推送日期]。 */
type RepoMeta = Record<string, [number | null, string | null]>;

export interface CveRow {
  cve_id: string;
  description: string | null;
  published: string | null;
  modified: string | null;
  poc_count: number;
  nuclei_count: number;
  msf_count: number;
  edb_count: number;
  vulhub_count: number;
  collection_count: number;
}

export interface ArtifactRow {
  cve_id: string;
  kind: Kind;
  url: string;
  name: string;
  stars: number | null;
  last_push: string | null;
}

/** `https://github.com/owner/repo/...` → `owner/repo`（小写），用来对仓库元数据里的星数。 */
export function repoKey(url: string): string | null {
  const match = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)/i.exec(url);
  return match ? `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}` : null;
}

/** 地址的最后一段（解码后）。 */
function tailOf(url: string): string {
  const tail = url.replace(/[?#].*$/, "").replace(/\/+$/, "").split("/").pop() ?? url;
  try {
    return decodeURIComponent(tail) || url;
  } catch {
    return tail;
  }
}

/** 一条的显示名：仓库根地址给 owner/repo，仓库里的文件给「owner/repo · 文件名」，其余给最后一段。 */
export function artifactName(url: string): string {
  const key = repoKey(url);
  if (!key) return tailOf(url);
  const path = url.replace(/^https?:\/\/(?:www\.)?github\.com\//i, "").replace(/[?#].*$/, "").replace(/\/+$/, "").split("/");
  return path.length <= 2 ? key : `${key} · ${tailOf(url)}`;
}

/** 索引里的日期是 `YYYY-MM-DD`；读不出来就当没有。 */
function dayOrNull(value: string | undefined): string | null {
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : null;
}

function timeOrNull(value: string | undefined): string | null {
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** 把索引的一条整理成一行 CVE；没有编号的丢掉。 */
export function toCveRow(entry: IndexEntry): CveRow | null {
  const cve = (entry.cve ?? "").trim().toUpperCase();
  if (!/^CVE-\d{4}-\d{4,}$/.test(cve)) return null;
  const description = (entry.desc ?? "").trim();
  return {
    cve_id: cve,
    description: description ? description.slice(0, 2000) : null,
    published: dayOrNull(entry.published),
    modified: timeOrNull(entry.modified),
    poc_count: entry.poc?.length ?? 0,
    nuclei_count: entry.nuclei?.length ?? 0,
    msf_count: entry.msf?.length ?? 0,
    edb_count: entry.edb?.length ?? 0,
    vulhub_count: entry.vulhub?.length ?? 0,
    collection_count: entry.collections?.length ?? 0,
  };
}

/** 一条 CVE 的利用条目：每类的每个地址一行，带上仓库星数与最后推送日期。 */
export function toArtifacts(entry: IndexEntry, meta: RepoMeta): ArtifactRow[] {
  const cve = (entry.cve ?? "").trim().toUpperCase();
  if (!cve) return [];
  const rows: ArtifactRow[] = [];
  for (const kind of KINDS) {
    for (const url of (entry[kind] ?? []) as string[]) {
      const href = url.trim();
      if (!href) continue;
      const key = repoKey(href);
      const [stars, lastPush] = key ? (meta[key] ?? [null, null]) : [null, null];
      rows.push({ cve_id: cve, kind, url: href, name: artifactName(href), stars, last_push: dayOrNull(lastPush ?? undefined) });
    }
  }
  return rows;
}

/** trending_poc.json 的形状：只取 landed（最近公开的一百条）。 */
interface Trending {
  landed?: Array<{ cve?: string; url?: string; name?: string; stars?: number; released?: string; kev?: boolean }>;
}

export interface LandedRow {
  url: string;
  cve_id: string | null;
  name: string;
  stars: number | null;
  released: string | null;
  in_kev: boolean;
}

/** 最近公开的利用：只留能用的行，网址是主键。 */
export function toLanded(trending: Trending): LandedRow[] {
  const rows: LandedRow[] = [];
  for (const entry of trending.landed ?? []) {
    const url = (entry.url ?? "").trim();
    if (!url) continue;
    const cve = (entry.cve ?? "").trim().toUpperCase();
    rows.push({
      url,
      cve_id: /^CVE-\d{4}-\d{4,}$/.test(cve) ? cve : null,
      name: (entry.name ?? "").trim() || artifactName(url),
      stars: typeof entry.stars === "number" ? entry.stars : null,
      released: timeOrNull(entry.released),
      in_kev: entry.kev === true,
    });
  }
  return rows;
}

async function getJson<T>(path: string, maxBytes: number): Promise<T> {
  const res = await guardedFetch(`${BASE}/${path}`, {
    headers: { accept: "application/json", "user-agent": "VulnHOT/poc-index sync" },
    timeoutMs: 120_000,
    maxBytes,
  });
  return JSON.parse(res.text()) as T;
}

/** 一次同步的规模：少于这个数就当作没拉全，不删旧数据（宁可留着一份旧的，也不要清空）。 */
const SANE_CVES = 20_000;
const BATCH = 800;

/**
 * 拉一份索引并写库：CVE 一行一个，利用条目一类一行。
 * 先写这一轮见过的行（`synced_at` 记成开始时间），最后删掉这一轮没见到的，索引里下架的内容随之消失。
 */
export async function syncPocIndex(): Promise<{ cves: number; artifacts: number; ms: number; skipped?: string }> {
  const started = Date.now();
  const runAt = new Date().toISOString();
  const entries = await getJson<IndexEntry[]>("CVE_list.json", LIST_BYTES);
  if (!Array.isArray(entries)) return { cves: 0, artifacts: 0, ms: Date.now() - started, skipped: "CVE_list.json is not an array" };

  // 仓库元数据只在有 GitHub 地址时用得上；它拉不下来就照旧写条目，只是没有星数。
  let meta: RepoMeta = {};
  try {
    meta = await getJson<RepoMeta>("repo_meta.json", META_BYTES);
  } catch {
    meta = {};
  }

  // 按批落库，避免在低内存设备上同时持有 8 万行 CVE 与 14 万行利用条目的双份数组。
  let cveCount = 0;
  let artifactCount = 0;
  let cveBatch: CveRow[] = [];
  let artBatch: ArtifactRow[] = [];

  const flushCves = async () => {
    if (!cveBatch.length) return;
    const batch = cveBatch;
    cveBatch = [];
    await sql`
      INSERT INTO poc_cve ${sql(batch, "cve_id", "description", "published", "modified", "poc_count",
        "nuclei_count", "msf_count", "edb_count", "vulhub_count", "collection_count")}
      ON CONFLICT (cve_id) DO UPDATE SET
        description = EXCLUDED.description, published = EXCLUDED.published, modified = EXCLUDED.modified,
        poc_count = EXCLUDED.poc_count, nuclei_count = EXCLUDED.nuclei_count, msf_count = EXCLUDED.msf_count,
        edb_count = EXCLUDED.edb_count, vulhub_count = EXCLUDED.vulhub_count,
        collection_count = EXCLUDED.collection_count, synced_at = ${runAt}::timestamptz`;
  };

  const flushArtifacts = async () => {
    if (!artBatch.length) return;
    const batch = artBatch;
    artBatch = [];
    await sql`
      INSERT INTO poc_artifact ${sql(batch, "cve_id", "kind", "url", "name", "stars", "last_push")}
      ON CONFLICT (cve_id, kind, url) DO UPDATE SET
        name = EXCLUDED.name, stars = EXCLUDED.stars, last_push = EXCLUDED.last_push,
        synced_at = ${runAt}::timestamptz`;
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    // 读完即释放原始节点引用，降低 GC 峰值。
    (entries as Array<IndexEntry | undefined>)[i] = undefined;
    const row = toCveRow(entry);
    if (!row) continue;
    cveCount++;
    cveBatch.push(row);
    if (cveBatch.length >= BATCH) await flushCves();

    const arts = toArtifacts(entry, meta);
    for (const a of arts) {
      artifactCount++;
      artBatch.push(a);
      if (artBatch.length >= BATCH) await flushArtifacts();
    }
  }
  await flushCves();
  await flushArtifacts();

  // 最近公开的利用（27 KB，同一轮一起更新）：搜索页在没有输入时按时间列它。
  try {
    const trending = await getJson<Trending>("trending_poc.json", META_BYTES);
    const landed = toLanded(trending);
    if (landed.length) {
      await sql`DELETE FROM poc_landed`;
      await sql`INSERT INTO poc_landed ${sql(landed, "url", "cve_id", "name", "stars", "released", "in_kev")}`;
    }
  } catch {
    /* 这一轮拿不到就留着上一轮的列表 */
  }

  // 这一轮没见到的行已经下架（或者索引暂时缺了一块）：只有规模看着正常才清，避免一次半截响应把表清空。
  if (cveCount >= SANE_CVES) {
    await sql`DELETE FROM poc_cve WHERE synced_at < ${runAt}::timestamptz`;
    await sql`DELETE FROM poc_artifact WHERE synced_at < ${runAt}::timestamptz`;
  }

  return { cves: cveCount, artifacts: artifactCount, ms: Date.now() - started };
}
