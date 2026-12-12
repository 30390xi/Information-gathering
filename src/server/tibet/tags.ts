/**
 * 读取时计算的标注：传播数据（统一口径）、重磅稿件、舆情等级。它们跟随互动数据、情感结论和设置变化，所以不存库。
 */
import { all, parseJson } from "../db.ts";
import { isHeavy, opinionLevel, spreadOf } from "./metrics.ts";
import { getTibetSettings } from "./settings.ts";
import {
  isGenre,
  isMediaLevel,
  isRegion,
  isRegionTag,
  type ItemTags,
  type Metrics,
  type OpinionLevel,
  type Platform,
  type SentimentLabel,
  type Spread,
} from "../../shared/types.ts";

/** items 表里和标注有关的列 */
export type TagColumns = {
  title: string;
  metrics: string;
  region: string | null;
  regions: string;
  media: string | null;
  media_level: string | null;
  genre: string | null;
  section: string | null;
  risk_tags: string;
  heavy_manual: number | null;
  tags_manual: string;
  title_fp: string;
};

export const TAG_COLUMNS_SQL = "i.region, i.regions, i.media, i.media_level, i.genre, i.section, i.risk_tags, i.heavy_manual, i.tags_manual, i.metrics_at";

/** 同标题（转载）在全部内容里的条数 - 1：新闻、数字报的「转载量」 */
export function reprintCounts(fps: string[]): Map<string, number> {
  const list = [...new Set(fps.filter(Boolean))];
  const out = new Map<string, number>();
  for (let i = 0; i < list.length; i += 400) {
    const part = list.slice(i, i + 400);
    for (const r of all<{ title_fp: string; n: number }>(`SELECT title_fp, COUNT(*) AS n FROM items WHERE title_fp IN (${part.map(() => "?").join(",")}) GROUP BY title_fp`, ...part)) {
      out.set(r.title_fp, Math.max(0, r.n - 1));
    }
  }
  return out;
}

export function spreadOfRow(row: Pick<TagColumns, "metrics" | "title_fp">, reprints: Map<string, number>): Spread {
  return spreadOf(parseJson<Metrics>(row.metrics, {}), row.title_fp ? reprints.get(row.title_fp) ?? 0 : 0, getTibetSettings().rules);
}

export function tagsOfRow(row: TagColumns, spread: Spread): ItemTags {
  const manual = parseJson<string[]>(row.tags_manual, []).filter((v): v is ItemTags["manual"][number] => v === "region" || v === "media" || v === "genre");
  const heavyManual = row.heavy_manual === null || row.heavy_manual === undefined ? null : row.heavy_manual === 1;
  if (heavyManual !== null) manual.push("heavy");
  const media = row.media || null;
  return {
    region: isRegionTag(row.region) ? row.region : null,
    regions: parseJson<string[]>(row.regions, []).filter(isRegion),
    media,
    mediaLevel: isMediaLevel(row.media_level) ? row.media_level : null,
    genre: isGenre(row.genre) ? row.genre : null,
    section: row.section || null,
    riskTags: parseJson<string[]>(row.risk_tags, []),
    heavy: isHeavy({ manual: heavyManual, media, section: row.section, title: row.title, spread }, getTibetSettings().rules),
    manual,
  };
}

export function levelOf(label: SentimentLabel | "pending" | "irrelevant" | null, spread: Spread, platform: Platform): OpinionLevel | null {
  return opinionLevel(label, spread, platform, getTibetSettings().rules);
}


/* ------------------------------------------------------------------ *
 * 列表筛选用的 SQL（和上面的判断口径一致；舆情表别名 m，内容表别名 i）
 * ------------------------------------------------------------------ */

const metric = (k: string) => `COALESCE(CAST(json_extract(i.metrics, '$.${k}') AS INTEGER), 0)`;

function reachSql(t: { reads: number; shares: number; comments: number }): { sql: string; params: number[] } {
  const parts: string[] = [];
  const params: number[] = [];
  if (t.reads > 0) {
    parts.push(`${metric("views")} >= ?`);
    params.push(t.reads);
  }
  if (t.shares > 0) {
    parts.push(`${metric("shares")} >= ?`);
    params.push(t.shares);
  }
  if (t.comments > 0) {
    parts.push(`${metric("comments")} >= ?`);
    params.push(t.comments);
  }
  return { sql: parts.length ? `(${parts.join(" OR ")})` : "0", params };
}

/** 舆情等级筛选条件 */
export function levelSql(level: OpinionLevel): { sql: string; params: (string | number)[] } {
  if (level === "positive") return { sql: "m.label = 'positive'", params: [] };
  const { l1, l2, routinePlatforms } = getTibetSettings().rules.levels;
  const a = reachSql(l1);
  const b = reachSql(l2);
  if (level === "l1") return { sql: `(m.label = 'negative' AND ${a.sql})`, params: a.params };
  if (level === "l2") return { sql: `(m.label = 'negative' AND NOT ${a.sql} AND ${b.sql})`, params: [...a.params, ...b.params] };
  const routine = routinePlatforms.length ? `m.platform IN (${routinePlatforms.map(() => "?").join(",")})` : "0";
  return {
    sql: `(m.label = 'negative' AND NOT ${a.sql} AND NOT ${b.sql} AND ${level === "l4" ? "" : "NOT "}${routine})`,
    params: [...a.params, ...b.params, ...routinePlatforms],
  };
}

/** 重磅稿件筛选条件 */
export function heavySql(): { sql: string; params: (string | number)[] } {
  const r = getTibetSettings().rules;
  const h = r.heavy;
  const conds: string[] = ["i.title LIKE '重磅%'", "i.title LIKE '【重磅%'", "i.title LIKE '[重磅%'"];
  const params: (string | number)[] = [];
  if (h.frontPage) conds.push("(i.section LIKE '01版%' OR i.section LIKE '1版%' OR i.section LIKE '第01版%' OR i.section LIKE '第1版%' OR i.section LIKE '头版%' OR i.section LIKE '一版%')");
  if (h.reads > 0) {
    conds.push(`${metric("views")} >= ?`);
    params.push(h.reads);
  }
  if (h.interactions > 0) {
    conds.push(`(${metric("shares")} + ${metric("comments")} + ${metric("collects")}${r.interactionsIncludeLikes ? ` + ${metric("likes")}` : ""}) >= ?`);
    params.push(h.interactions);
  }
  if (h.shares > 0) {
    conds.push(`${metric("shares")} >= ?`);
    params.push(h.shares);
  }
  if (h.reprints > 0) {
    conds.push("(i.title_fp != '' AND (SELECT COUNT(*) FROM items x WHERE x.title_fp = i.title_fp) - 1 >= ?)");
    params.push(h.reprints);
  }
  return { sql: `(i.heavy_manual = 1 OR (i.heavy_manual IS NULL AND i.media IS NOT NULL AND (${conds.join(" OR ")})))`, params };
}
