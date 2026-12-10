/**
 * Excel 导出：
 *   reportXlsx       报告的数据（专报：全部稿件明细；日报、周报、月报：区间内全部舆情）+ 负面、正面、各类统计
 *   mentionsXlsx     采集结果导出（《舆情需求数据清单》的字段：标题、链接、发布时间、正文、作者、省份、城市、采集时间、情感、摘要、命中关键词……）
 *   regionDailyXlsx  七地市每天的正面、负面信息：每日汇总、平台分布、正负面明细（阅读量、互动量、原文链接）
 */
import { all } from "../db.ts";
import { writeXlsx, type XCell, type XSheet } from "../lib/xlsx.ts";
import { listMentions, type ListScope } from "../queries.ts";
import { DEFAULT_SPECIAL_MEDIA } from "../tibet/media.ts";
import {
  MEDIA_LEVEL_TEXT,
  OPINION_LEVEL_TEXT,
  PLATFORM_LABEL,
  PUBLISHER_LABEL,
  REGIONS,
  REGION_FULL,
  RISK_LABEL,
  type MentionFilter,
  type MentionView,
  type ReportContent,
  type ReportRow,
  type ReportStat,
  type SentimentLabel,
} from "../../shared/types.ts";
import { rowsIn, type Scope } from "./data.ts";
import { shiftDay } from "../brief/period.ts";
import { dayEndIso, dayStartIso } from "./compose.ts";

const LABEL_TEXT: Record<SentimentLabel | "pending", string> = { positive: "正面", neutral: "中性", negative: "负面", pending: "待研判" };
const bj = (iso: string | null) => (iso ? new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ") : "");
const bjDay = (iso: string) => new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 10);
const link = (r: { url: string; title: string }): XCell => (r.url ? { text: r.title, link: r.url } : r.title);
const urlCell = (url: string): XCell => (url ? { text: url, link: url } : "");

const ROW_COLUMNS = [
  { header: "序号", width: 6 },
  { header: "发布媒体 / 账号", width: 16 },
  { header: "平台", width: 9 },
  { header: "稿件标题", width: 46, wrap: true },
  { header: "刊播时间", width: 17 },
  { header: "体裁", width: 7 },
  { header: "内容要点", width: 50, wrap: true },
  { header: "地市", width: 10 },
  { header: "情感", width: 7 },
  { header: "舆情等级", width: 13 },
  { header: "是否重磅", width: 8 },
  { header: "阅读量", width: 10 },
  { header: "点赞", width: 9 },
  { header: "评论", width: 9 },
  { header: "转发", width: 9 },
  { header: "收藏", width: 9 },
  { header: "互动量", width: 10 },
  { header: "转载量", width: 8 },
  { header: "原文链接", width: 40 },
];

function rowCells(r: ReportRow, i: number): XCell[] {
  return [
    i + 1,
    r.media ?? r.source,
    PLATFORM_LABEL[r.platform],
    link(r),
    bj(r.publishedAt),
    r.genre ?? "",
    r.summary,
    r.regions.length ? r.regions.join("、") : r.region ?? "",
    LABEL_TEXT[r.label],
    r.level ? OPINION_LEVEL_TEXT[r.level] : "",
    r.heavy ? "是" : "否",
    r.spread.reads,
    r.spread.likes,
    r.spread.comments,
    r.spread.shares,
    r.spread.collects,
    r.spread.interactions,
    r.spread.reprints,
    urlCell(r.url),
  ];
}

const statSheet = (name: string, keyHeader: string, stats: ReportStat[]): XSheet => ({
  name,
  columns: [{ header: keyHeader, width: 16 }, { header: "条数", width: 10 }, { header: "正面", width: 10 }, { header: "负面", width: 10 }],
  rows: stats.map((s) => [s.label, s.count, s.positive, s.negative]),
});

export function reportXlsx(c: ReportContent): Buffer {
  const scope: Scope = {
    start: dayStartIso(c.params.startDay),
    end: dayEndIso(c.params.endDay),
    projectIds: c.params.projectIds,
    ...(c.kind === "special" ? { media: c.params.media ?? DEFAULT_SPECIAL_MEDIA, platforms: c.params.platforms ?? null, heavyOnly: c.params.heavyOnly === true } : {}),
  };
  const all = rowsIn(scope, { order: "time", limit: 50_000 });
  const title = `${c.params.startDay === c.params.endDay ? c.params.endDay : `${c.params.startDay} 至 ${c.params.endDay}`}`;
  const sheets: XSheet[] = [
    { name: c.kind === "special" ? "稿件明细" : "舆情明细", title: `${c.kind === "special" ? c.params.subject || "官方媒体发布西藏文旅" : "西藏文旅舆情"}明细（${title}，共 ${all.length} 条）`, columns: ROW_COLUMNS, rows: all.map(rowCells) },
    { name: "负面舆情", columns: ROW_COLUMNS, rows: all.filter((r) => r.label === "negative").map(rowCells) },
    { name: "正面舆情", columns: ROW_COLUMNS, rows: all.filter((r) => r.label === "positive").map(rowCells) },
    statSheet("地市统计", "地市", c.regions),
    statSheet("平台统计", "平台", c.platforms),
    statSheet("高频媒体", "媒体 / 渠道", c.topChannels),
  ];
  if (c.media.length) sheets.push(statSheet("发布媒体统计", "发布媒体", c.media));
  if (c.months.length) sheets.push(statSheet("月度统计", "月份", c.months));
  return writeXlsx(sheets);
}

/* ------------------------------------------------------------------ *
 * 采集结果导出
 * ------------------------------------------------------------------ */

export function mentionsXlsx(filter: MentionFilter, scope: ListScope, maxRows = 20_000): Buffer {
  const rows: MentionView[] = [];
  for (let page = 1; page <= Math.ceil(maxRows / 200); page += 1) {
    const r = listMentions(filter, scope, page, 200);
    rows.push(...r.items);
    if (rows.length >= r.total || !r.items.length) break;
  }
  const bodies = new Map<number, string>();
  const ids = rows.map((m) => m.item.id);
  for (let i = 0; i < ids.length; i += 400) {
    const part = ids.slice(i, i + 400);
    for (const b of all<{ item_id: number; content: string }>(`SELECT item_id, substr(content, 1, 5000) AS content FROM item_bodies WHERE item_id IN (${part.map(() => "?").join(",")})`, ...part)) bodies.set(b.item_id, b.content);
  }
  return writeXlsx([
    {
      name: "舆情数据",
      title: `舆情数据导出（${rows.length} 条，导出时间 ${bj(new Date().toISOString())}）`,
      columns: [
        { header: "序号", width: 6 },
        { header: "标题", width: 44, wrap: true },
        { header: "原文链接", width: 36 },
        { header: "发布时间", width: 17 },
        { header: "采集时间", width: 17 },
        { header: "平台", width: 9 },
        { header: "发布媒体", width: 12 },
        { header: "媒体类型", width: 10 },
        { header: "来源网站", width: 14 },
        { header: "作者 / 账号", width: 14 },
        { header: "省份", width: 7 },
        { header: "城市（地市）", width: 12 },
        { header: "情感", width: 7 },
        { header: "分数", width: 6 },
        { header: "舆情等级", width: 13 },
        { header: "风险", width: 6 },
        { header: "类别", width: 10 },
        { header: "风险子类", width: 16 },
        { header: "体裁", width: 7 },
        { header: "是否重磅", width: 8 },
        { header: "发布主体", width: 8 },
        { header: "阅读量", width: 10 },
        { header: "点赞", width: 9 },
        { header: "评论", width: 9 },
        { header: "转发", width: 9 },
        { header: "收藏", width: 9 },
        { header: "互动量", width: 10 },
        { header: "转载量", width: 8 },
        { header: "数据更新时间", width: 17 },
        { header: "摘要", width: 50, wrap: true },
        { header: "命中关键词", width: 24, wrap: true },
        { header: "所属项目", width: 14 },
        { header: "正文", width: 60, wrap: true },
      ],
      rows: rows.map((m, i) => {
        const t = m.item.tags;
        const label = m.effective.relevant === false ? "不相关" : m.effective.label ? { positive: "正面", neutral: "中性", negative: "负面" }[m.effective.label] : "待研判";
        return [
          i + 1,
          link(m.item),
          urlCell(m.item.url),
          bj(m.item.publishedAt ?? m.item.firstSeenAt),
          bj(m.item.firstSeenAt),
          PLATFORM_LABEL[m.item.platform],
          t.media ?? "",
          t.mediaLevel ? MEDIA_LEVEL_TEXT[t.mediaLevel] : "",
          m.item.siteName ?? m.item.sourceName,
          m.item.author ?? "",
          t.region ? "西藏" : "",
          t.regions.length ? t.regions.map((r) => REGION_FULL[r]).join("、") : t.region === "全域" ? "全域" : "",
          label,
          m.effective.score ?? "",
          m.level ? OPINION_LEVEL_TEXT[m.level] : "",
          m.ai.risk ? RISK_LABEL[m.ai.risk] : "",
          m.ai.category ?? "",
          t.riskTags.join("、"),
          t.genre ?? "",
          t.heavy ? "是" : "否",
          m.ai.publisher ? PUBLISHER_LABEL[m.ai.publisher] : "",
          m.item.spread.reads,
          m.item.spread.likes,
          m.item.spread.comments,
          m.item.spread.shares,
          m.item.spread.collects,
          m.item.spread.interactions,
          m.item.spread.reprints,
          bj(m.item.firstSeenAt),
          m.ai.summary || m.item.summary,
          m.terms.map((x) => (x.length > 40 ? `${x.slice(0, 40)}…` : x)).join("、"),
          m.projectName,
          bodies.get(m.item.id) ?? "",
        ];
      }),
    },
  ]);
}

/* ------------------------------------------------------------------ *
 * 七地市每日正面、负面信息
 * ------------------------------------------------------------------ */

export function regionDailyXlsx(startDay: string, endDay: string, projectIds: number[] | null): Buffer {
  const scope: Scope = { start: dayStartIso(startDay), end: dayEndIso(endDay), projectIds };
  const allCounts = rowsIn(scope, { order: "time", limit: 100_000 });
  const rows = allCounts.filter((r) => r.label === "positive" || r.label === "negative");
  type Acc = { total: number; pos: number; neg: number; neu: number; reads: number; inter: number };
  const empty = (): Acc => ({ total: 0, pos: 0, neg: 0, neu: 0, reads: 0, inter: 0 });
  const byDay = new Map<string, Map<string, Acc>>();
  const byPlatform = new Map<string, { pos: number; neg: number }>();
  const regionKeys = [...REGIONS, "全域"] as string[];
  for (const r of allCounts) {
    const day = bjDay(r.publishedAt);
    const keys = r.regions.length ? r.regions : r.region === "全域" ? ["全域"] : [];
    for (const k of keys) {
      const m = byDay.get(day) ?? new Map<string, Acc>();
      const a = m.get(k) ?? empty();
      a.total += 1;
      if (r.label === "positive") a.pos += 1;
      else if (r.label === "negative") a.neg += 1;
      else a.neu += 1;
      a.reads += r.spread.reads;
      a.inter += r.spread.interactions;
      m.set(k, a);
      byDay.set(day, m);
      if (r.label === "positive" || r.label === "negative") {
        const pk = `${day}|${k}|${r.platform}`;
        const p = byPlatform.get(pk) ?? { pos: 0, neg: 0 };
        if (r.label === "positive") p.pos += 1;
        else p.neg += 1;
        byPlatform.set(pk, p);
      }
    }
  }
  const days: string[] = [];
  for (let d = startDay; d <= endDay; d = shiftDay(d, 1)) days.push(d);
  const summary: XCell[][] = [];
  for (const day of days) {
    for (const k of regionKeys) {
      const a = byDay.get(day)?.get(k) ?? empty();
      summary.push([day, k === "全域" ? "全域" : REGION_FULL[k as (typeof REGIONS)[number]], a.total, a.pos, a.neg, a.neu, a.reads, a.inter]);
    }
  }
  const platformRows: XCell[][] = [...byPlatform]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, v]) => {
      const [day, region, platform] = key.split("|") as [string, string, keyof typeof PLATFORM_LABEL];
      return [day, region === "全域" ? "全域" : REGION_FULL[region as (typeof REGIONS)[number]], PLATFORM_LABEL[platform] ?? platform, v.pos, v.neg];
    });
  const detail: XCell[][] = [];
  for (const r of rows) {
    const keys = r.regions.length ? r.regions : r.region === "全域" ? ["全域"] : [];
    if (!keys.length) continue;
    detail.push([
      bjDay(r.publishedAt),
      keys.map((k) => (k === "全域" ? "全域" : REGION_FULL[k as (typeof REGIONS)[number]])).join("、"),
      PLATFORM_LABEL[r.platform],
      r.label === "positive" ? "正面" : "负面",
      r.level ? OPINION_LEVEL_TEXT[r.level] : "",
      link(r),
      r.media ?? r.source,
      r.summary,
      r.spread.reads,
      r.spread.interactions,
      r.spread.shares,
      r.spread.comments,
      r.spread.collects,
      r.spread.likes,
      bj(r.publishedAt),
      urlCell(r.url),
    ]);
  }
  return writeXlsx([
    {
      name: "每日汇总",
      title: `西藏七地市文旅舆情每日汇总（${startDay} 至 ${endDay}）`,
      columns: [
        { header: "日期", width: 12 },
        { header: "地市", width: 11 },
        { header: "信息总量", width: 10 },
        { header: "正面", width: 8 },
        { header: "负面", width: 8 },
        { header: "中性及待研判", width: 12 },
        { header: "阅读量合计", width: 12 },
        { header: "互动量合计", width: 12 },
      ],
      rows: summary,
    },
    {
      name: "平台分布",
      columns: [
        { header: "日期", width: 12 },
        { header: "地市", width: 11 },
        { header: "平台", width: 10 },
        { header: "正面", width: 8 },
        { header: "负面", width: 8 },
      ],
      rows: platformRows,
    },
    {
      name: "正负面明细",
      columns: [
        { header: "日期", width: 12 },
        { header: "地市", width: 14 },
        { header: "平台", width: 9 },
        { header: "情感", width: 7 },
        { header: "舆情等级", width: 13 },
        { header: "标题", width: 46, wrap: true },
        { header: "发布媒体 / 账号", width: 16 },
        { header: "内容概要", width: 46, wrap: true },
        { header: "阅读量", width: 10 },
        { header: "互动量", width: 10 },
        { header: "转发", width: 8 },
        { header: "评论", width: 8 },
        { header: "收藏", width: 8 },
        { header: "点赞", width: 8 },
        { header: "发布时间", width: 17 },
        { header: "原文链接", width: 40 },
      ],
      rows: detail,
    },
  ]);
}
