/**
 * 报告的数据：按发布时间（北京时间）统计，一条内容只算一次——同一篇被几个项目收录时，取最负面的那个结论
 * （负面 > 正面 > 中性 > 待研判）；判为不相关的、在回收站里的不算；命中「内部专用」风险词的内容默认不进报告。
 *
 * 计数都在 SQL 里做（数据量大时不把全部内容读进内存），表格只读排在前面的那些条目。
 */
import { all, get, type Param } from "../db.ts";
import { hostOf } from "../lib/text.ts";
import { internalRiskGroups } from "../tibet/enrich.ts";
import { TAG_COLUMNS_SQL, levelOf, reprintCounts, spreadOfRow, tagsOfRow, type TagColumns } from "../tibet/tags.ts";
import { getTibetSettings } from "../tibet/settings.ts";
import {
  PLATFORM_LABEL,
  REGIONS,
  isPlatform,
  type Platform,
  type Region,
  type ReportCounts,
  type ReportRow,
  type ReportStat,
  type SentimentLabel,
} from "../../shared/types.ts";

export type Scope = {
  start: string;
  end: string;
  projectIds: number[] | null;
  /** 只统计官方媒体：null = 不限；[] = 任一官方媒体；否则这些媒体 */
  media?: string[] | null;
  platforms?: Platform[] | null;
  heavyOnly?: boolean;
  /** 包含命中「内部专用」风险词的内容 */
  includeInternal?: boolean;
};

const RANK_SQL = "CASE m.label WHEN 'negative' THEN 0 WHEN 'positive' THEN 1 WHEN 'neutral' THEN 2 ELSE 3 END";
const K = 10_000_000_000;
const LABELS: (SentimentLabel | "pending")[] = ["negative", "positive", "neutral", "pending"];

/** 一条内容一行：x(item_id, k)，k = 结论排名 × 10^10 + 代表命中的 id */
function itemCte(s: Scope): { sql: string; params: Param[] } {
  const where: string[] = ["m.deleted_at IS NULL", "m.published_at >= ?", "m.published_at < ?", "m.label != 'irrelevant'"];
  const params: Param[] = [s.start, s.end];
  if (s.projectIds?.length) {
    where.push(`m.project_id IN (${s.projectIds.map(() => "?").join(",")})`);
    params.push(...s.projectIds);
  }
  if (s.media) {
    if (s.media.length) {
      where.push(`i.media IN (${s.media.map(() => "?").join(",")})`);
      params.push(...s.media);
    } else where.push("i.media IS NOT NULL");
  }
  if (s.platforms?.length) {
    where.push(`i.platform IN (${s.platforms.map(() => "?").join(",")})`);
    params.push(...s.platforms);
  }
  if (!s.includeInternal) {
    const internal = [...internalRiskGroups()];
    if (internal.length) {
      where.push(`NOT EXISTS (SELECT 1 FROM json_each(i.risk_tags) WHERE value IN (${internal.map(() => "?").join(",")}))`);
      params.push(...internal);
    }
  }
  return {
    sql: `WITH x AS (SELECT m.item_id, MIN(${RANK_SQL} * ${K} + m.id) AS k FROM mentions m JOIN items i ON i.id = m.item_id WHERE ${where.join(" AND ")} GROUP BY m.item_id)`,
    params,
  };
}

const labelOfRank = (k: number): SentimentLabel | "pending" => LABELS[Math.floor(k / K)] ?? "pending";

export function countsIn(s: Scope): ReportCounts {
  const cte = itemCte(s);
  const out: ReportCounts = { total: 0, positive: 0, neutral: 0, negative: 0, pending: 0 };
  for (const r of all<{ r: number; n: number }>(`${cte.sql} SELECT k / ${K} AS r, COUNT(*) AS n FROM x GROUP BY r`, ...cte.params)) {
    const label = LABELS[r.r] ?? "pending";
    out[label] += r.n;
    out.total += r.n;
  }
  return out;
}

type Grouped = { key: string; n: number; neg: number; pos: number };

function grouped(s: Scope, select: string, from = "", groupBy = "g"): Grouped[] {
  const cte = itemCte(s);
  return all<Grouped>(
    `${cte.sql} SELECT ${select} AS key, COUNT(*) AS n, SUM(x.k / ${K} = 0) AS neg, SUM(x.k / ${K} = 1) AS pos
       FROM x JOIN items i ON i.id = x.item_id ${from} GROUP BY ${groupBy === "g" ? "key" : groupBy} ORDER BY n DESC`,
    ...cte.params,
  );
}

const stat = (key: string, label: string, g: Pick<Grouped, "n" | "neg" | "pos">): ReportStat => ({ key, label, count: g.n, negative: g.neg ?? 0, positive: g.pos ?? 0 });

export function platformStats(s: Scope): ReportStat[] {
  return grouped(s, "i.platform").map((g) => stat(g.key, isPlatform(g.key) ? PLATFORM_LABEL[g.key] : g.key, g));
}

/** 社交、视频平台按平台名，新闻网站按网站名合并（「新浪网」「网易」「搜狐号」……） */
const SITE_FAMILY: [RegExp, string][] = [
  [/(^|\.)sina\.(com\.cn|cn)$/, "新浪网"],
  [/(^|\.)163\.com$/, "网易"],
  [/(^|\.)sohu\.com$/, "搜狐网"],
  [/(^|\.)qq\.com$/, "腾讯网"],
  [/(^|\.)ifeng\.com$/, "凤凰网"],
  [/(^|\.)thepaper\.cn$/, "澎湃新闻"],
];

/** 这些平台按网站 / 报纸名称算渠道（哔哩哔哩、人民日报……），社交平台按平台名（抖音、微信、微博……） */
const NAMED_BY_SITE = new Set(["news", "web", "other", "app", "video", "paper", "forum", "qa", "complaint", "review"]);

function channelOf(platform: string, siteName: string | null, url: string | null): string {
  if (isPlatform(platform) && !NAMED_BY_SITE.has(platform)) {
    if (platform === "selfmedia") {
      const host = hostOf(url ?? "");
      if (/baidu\.com$/.test(host)) return "百家号";
      if (/sohu\.com$/.test(host)) return "搜狐号";
      if (/163\.com$/.test(host)) return "网易号";
      if (/ifeng\.com$/.test(host)) return "大风号";
      return "自媒体号";
    }
    return platform === "wechat" ? "微信" : PLATFORM_LABEL[platform];
  }
  const host = hostOf(url ?? "");
  for (const [re, name] of SITE_FAMILY) if (re.test(host)) return name;
  return (siteName || host || (isPlatform(platform) ? PLATFORM_LABEL[platform] : "其他")).slice(0, 20);
}

/** 高频报道媒体 / 渠道 */
export function channelStats(s: Scope, top = 10): ReportStat[] {
  const cte = itemCte(s);
  const rows = all<{ platform: string; site_name: string | null; url: string; n: number; neg: number; pos: number }>(
    `${cte.sql} SELECT i.platform, i.site_name, MIN(i.url) AS url, COUNT(*) AS n, SUM(x.k / ${K} = 0) AS neg, SUM(x.k / ${K} = 1) AS pos
       FROM x JOIN items i ON i.id = x.item_id GROUP BY i.platform, i.site_name, CASE WHEN i.platform IN ('news', 'web', 'other', 'app', 'selfmedia') THEN substr(i.url, 1, instr(substr(i.url, 9), '/') + 8) ELSE '' END`,
    ...cte.params,
  );
  const map = new Map<string, ReportStat>();
  for (const r of rows) {
    const name = channelOf(r.platform, r.site_name, r.url);
    const cur = map.get(name) ?? { key: name, label: name, count: 0, negative: 0, positive: 0 };
    cur.count += r.n;
    cur.negative += r.neg;
    cur.positive += r.pos;
    map.set(name, cur);
  }
  return [...map.values()].sort((a, b) => b.count - a.count).slice(0, top);
}

/** 七地市（提到就算，一条内容可能算进几个地市）+ 全域 */
export function regionStats(s: Scope): ReportStat[] {
  const cte = itemCte(s);
  const rows = all<Grouped>(
    `${cte.sql} SELECT j.value AS key, COUNT(*) AS n, SUM(x.k / ${K} = 0) AS neg, SUM(x.k / ${K} = 1) AS pos
       FROM x JOIN items i ON i.id = x.item_id, json_each(i.regions) j GROUP BY j.value`,
    ...cte.params,
  );
  const wide = get<Grouped>(
    `${cte.sql} SELECT '全域' AS key, COUNT(*) AS n, SUM(x.k / ${K} = 0) AS neg, SUM(x.k / ${K} = 1) AS pos FROM x JOIN items i ON i.id = x.item_id WHERE i.region = '全域'`,
    ...cte.params,
  );
  const by = new Map(rows.map((r) => [r.key, r]));
  return [...REGIONS.map((r) => stat(r, r, by.get(r) ?? { n: 0, neg: 0, pos: 0 })), stat("全域", "全域", wide ?? { n: 0, neg: 0, pos: 0 })];
}

export function mediaStats(s: Scope): ReportStat[] {
  return grouped(s, "i.media", "WHERE i.media IS NOT NULL").map((g) => stat(g.key, g.key, g));
}

export function monthStats(s: Scope): ReportStat[] {
  const cte = itemCte(s);
  return all<Grouped>(
    `${cte.sql} SELECT strftime('%Y-%m', m.published_at, '+8 hours') AS key, COUNT(*) AS n, SUM(x.k / ${K} = 0) AS neg, SUM(x.k / ${K} = 1) AS pos
       FROM x JOIN mentions m ON m.id = x.k % ${K} GROUP BY key ORDER BY key`,
    ...cte.params,
  ).map((g) => stat(g.key, `${Number(g.key.slice(5))}月`, g));
}

/* ------------------------------------------------------------------ *
 * 表格里的条目
 * ------------------------------------------------------------------ */

type RowSql = TagColumns & {
  mid: number;
  item_id: number;
  k: number;
  url: string;
  summary: string;
  author: string | null;
  site_name: string | null;
  platform: string;
  published_at: string;
  ai_summary: string | null;
  risk: string | null;
  category: string | null;
};

const ENGAGE_SQL = `(COALESCE(json_extract(i.metrics, '$.shares'), 0) + COALESCE(json_extract(i.metrics, '$.comments'), 0) + COALESCE(json_extract(i.metrics, '$.likes'), 0) + COALESCE(json_extract(i.metrics, '$.collects'), 0) + COALESCE(json_extract(i.metrics, '$.views'), 0) / 20)`;

export type RowQuery = { label?: SentimentLabel; where?: string; params?: Param[]; order?: "engage" | "time"; limit: number };

/** 「文化」类风险子类：表格里标题前标（文化）而不是地市 */
const CULTURE_TAGS = /文保|文化|涉外|宗教|民俗/;

export function rowsIn(s: Scope, q: RowQuery): ReportRow[] {
  const cte = itemCte(s);
  const conds: string[] = [];
  const params: Param[] = [...cte.params];
  if (q.label) {
    conds.push(`x.k / ${K} = ?`);
    params.push(LABELS.indexOf(q.label));
  }
  if (q.where) {
    conds.push(q.where);
    params.push(...(q.params ?? []));
  }
  const rows = all<RowSql>(
    `${cte.sql} SELECT x.k, x.k % ${K} AS mid, x.item_id, i.title, i.url, i.summary, i.author, i.site_name, i.platform, i.metrics, i.title_fp, ${TAG_COLUMNS_SQL},
            m.published_at, m.ai_summary, m.risk, m.category
       FROM x JOIN items i ON i.id = x.item_id JOIN mentions m ON m.id = x.k % ${K}
      ${conds.length ? `WHERE ${conds.join(" AND ")}` : ""}
      ORDER BY ${q.order === "time" ? "m.published_at" : `${ENGAGE_SQL} DESC, m.published_at DESC`} LIMIT ?`,
    ...params,
    q.limit,
  );
  const reprints = reprintCounts(rows.map((r) => r.title_fp));
  const heavyOnly = s.heavyOnly === true;
  const out: ReportRow[] = [];
  for (const r of rows) {
    const spread = spreadOfRow(r, reprints);
    const tags = tagsOfRow(r, spread);
    if (heavyOnly && !tags.heavy) continue;
    const label = labelOfRank(r.k);
    const platform = (isPlatform(r.platform) ? r.platform : "other") as Platform;
    const culture = tags.riskTags.find((t) => CULTURE_TAGS.test(t));
    out.push({
      mentionId: r.mid,
      itemId: r.item_id,
      title: r.title,
      url: r.url,
      platform,
      source: tags.media ?? (r.author || r.site_name || PLATFORM_LABEL[platform]),
      media: tags.media,
      author: r.author,
      publishedAt: r.published_at,
      region: tags.region,
      regions: tags.regions,
      tag: culture && label === "negative" ? "文化" : tags.region,
      label,
      level: levelOf(label, spread, platform),
      genre: tags.genre,
      heavy: tags.heavy,
      summary: (r.ai_summary || r.summary || "").replace(/\s+/g, " ").trim().slice(0, 200),
      spread,
    });
  }
  return out;
}

/** 负面条目的排序：等级（Ⅰ级最前）→ 互动量 → 阅读量 */
const LEVEL_ORDER: Record<string, number> = { l1: 0, l2: 1, l3: 2, l4: 3, positive: 4 };
export function sortNegatives(rows: ReportRow[]): ReportRow[] {
  return [...rows].sort(
    (a, b) => (LEVEL_ORDER[a.level ?? "l4"] ?? 5) - (LEVEL_ORDER[b.level ?? "l4"] ?? 5) || b.spread.interactions - a.spread.interactions || b.spread.reads - a.spread.reads,
  );
}
export function sortByReach(rows: ReportRow[]): ReportRow[] {
  return [...rows].sort((a, b) => b.spread.reads - a.spread.reads || b.spread.interactions - a.spread.interactions);
}

/** 同一篇的转载只留一条（标题相同的，留传播最广的） */
export function dedupeTitles(rows: ReportRow[]): ReportRow[] {
  const seen = new Set<string>();
  const out: ReportRow[] = [];
  for (const r of rows) {
    const key = r.title.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 30);
    if (key && seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/** 官方通知公告（周报的「政务舆情」）：政务新媒体或 AI 判为官方发布的闭园、限流、提醒类内容 */
export function noticeRows(s: Scope, limit: number): ReportRow[] {
  const words = ["闭园", "暂停", "公告", "提醒", "通知", "注意", "开放", "管控", "限流", "预约"];
  return rowsIn(s, {
    where: `(i.media_level = 'gov' OR m.publisher = 'official') AND (${words.map(() => "i.title LIKE ?").join(" OR ")})`,
    params: words.map((w) => `%${w}%`),
    limit,
  });
}

/** 专题（冬游西藏）：标题或摘要里含专题词的内容 */
export function topicScope(words: string[]): { where: string; params: Param[] } {
  const list = words.filter(Boolean);
  if (!list.length) return { where: "0", params: [] };
  return { where: `(${list.map(() => "(i.title LIKE ? OR i.summary LIKE ?)").join(" OR ")})`, params: list.flatMap((w) => [`%${w}%`, `%${w}%`]) };
}

export function topicCounts(s: Scope, words: string[]): ReportCounts {
  const cte = itemCte(s);
  const t = topicScope(words);
  const out: ReportCounts = { total: 0, positive: 0, neutral: 0, negative: 0, pending: 0 };
  for (const r of all<{ r: number; n: number }>(`${cte.sql} SELECT x.k / ${K} AS r, COUNT(*) AS n FROM x JOIN items i ON i.id = x.item_id WHERE ${t.where} GROUP BY r`, ...cte.params, ...t.params)) {
    const label = LABELS[r.r] ?? "pending";
    out[label] += r.n;
    out.total += r.n;
  }
  return out;
}

/** 报告默认统计的项目（设置里选的，没选 = 全部） */
export function defaultProjectIds(): number[] | null {
  return getTibetSettings().report.projectIds;
}

export function regionsWithoutNegatives(stats: ReportStat[]): Region[] {
  return REGIONS.filter((r) => !(stats.find((s) => s.key === r)?.negative ?? 0));
}


