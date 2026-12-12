/**
 * 报告的 Word 版式：照以往的《西藏文旅舆情监测日报 / 周报 / 月报 / 专报》排：
 *   报头「内部资料」、红色大字刊名、期号、编发单位与日期、红线；
 *   正文按「一、负面舆情top」「二、正面舆情top」……分节，表格列与以往一致，标题可点击打开原文；
 *   文末「报送」栏和「印发」栏。专报另附全部稿件明细（发布媒体、平台、标题、刊播时间、体裁、内容要点、传播数据、是否重磅）。
 */
import { P, writeDocx, type Block, type CellValue, type Para, type Table } from "../lib/docx.ts";
import { fmtCount } from "../tibet/metrics.ts";
import { PLATFORM_LABEL, REPORT_KIND_TEXT, type ReportContent, type ReportRow } from "../../shared/types.ts";
import { cnDay, KIND_TITLE } from "./compose.ts";

const CN = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十"];

const H1 = (text: string): Para => ({ kind: "p", runs: [{ text, font: "hei", size: 16 }], indent: true, align: "left", keepNext: true, before: 6 });
const H2 = (text: string): Para => ({ kind: "p", runs: [{ text, font: "kai", size: 16 }], indent: true, align: "left", keepNext: true });
const H3 = (text: string): Para => ({ kind: "p", runs: [{ text, font: "fang", size: 16, bold: true }], indent: true, align: "left", keepNext: true });

/** 「2026-12-1」 */
const shortDate = (iso: string) => {
  const t = new Date(Date.parse(iso) + 8 * 3_600_000);
  return `${t.getUTCFullYear()}-${t.getUTCMonth() + 1}-${t.getUTCDate()}`;
};
/** 「2026-12-01 10:30」 */
const dateTime = (iso: string) => new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");

const titleCell = (r: ReportRow, withTag: boolean): CellValue => ({ text: `${withTag && r.tag ? `（${r.tag}）` : ""}${r.title}`, ...(r.url ? { link: r.url } : {}) });
const summaryOf = (r: ReportRow) => `${r.summary || "—"}（${PLATFORM_LABEL[r.platform]}${r.source && r.source !== PLATFORM_LABEL[r.platform] ? `·${r.source}` : ""}）`;
/** 转载（转发）：社交平台是转发数，新闻、数字报是全网转载数 */
const reposts = (r: ReportRow) => r.spread.shares || r.spread.reprints;

function rowTable(kind: "daily" | "weekly-neg" | "weekly-pos" | "special", rows: ReportRow[], extra: CellValue[][] = []): Table {
  if (kind === "daily") {
    return {
      kind: "table",
      widths: [6, 30, 9, 9, 9, 37],
      header: ["序号", "标题", "互动量", "转发量", "浏览量", "舆情概要"],
      align: ["center", "left", "center", "center", "center", "left"],
      rows: [...rows.map((r, i) => [i + 1, titleCell(r, true), fmtCount(r.spread.interactions), fmtCount(reposts(r)), fmtCount(r.spread.reads), summaryOf(r)]), ...extra],
    };
  }
  if (kind === "special") {
    return {
      kind: "table",
      widths: [6, 26, 11, 9, 9, 9, 30],
      header: ["序号", "标题", "发布账号", "互动量", "转发量", "浏览量", "舆情概要"],
      align: ["center", "left", "center", "center", "center", "center", "left"],
      rows: rows.map((r, i) => [i + 1, titleCell(r, false), r.source, fmtCount(r.spread.interactions), fmtCount(reposts(r)), fmtCount(r.spread.reads), r.summary || "—"]),
    };
  }
  const neg = kind === "weekly-neg";
  return {
    kind: "table",
    widths: [6, 28, 11, 9, 9, 9, 28],
    header: ["序号", "标题", "发布时间", neg ? "互动量" : "浏览量", "转发量", "评论量", "舆情概要"],
    align: ["center", "left", "center", "center", "center", "center", "left"],
    rows: rows.map((r, i) => [i + 1, titleCell(r, neg), shortDate(r.publishedAt), fmtCount(neg ? r.spread.interactions : r.spread.reads), fmtCount(reposts(r)), fmtCount(r.spread.comments), summaryOf(r)]),
  };
}

/** 专报附件：全部稿件明细 */
function detailTable(rows: ReportRow[]): Table {
  return {
    kind: "table",
    widths: [5, 9, 7, 22, 10, 6, 21, 7, 7, 7, 5],
    size: 8,
    header: ["序号", "发布媒体", "平台", "稿件标题", "刊播时间", "体裁", "内容要点", "阅读量", "转载（转发）", "互动量", "重磅"],
    align: ["center", "center", "center", "left", "center", "center", "left", "center", "center", "center", "center"],
    rows: rows.map((r, i) => [
      i + 1,
      r.media ?? r.source,
      r.platform === "news" ? "媒体官网" : PLATFORM_LABEL[r.platform],
      { text: r.title, ...(r.url ? { link: r.url } : {}) },
      dateTime(r.publishedAt),
      r.genre ?? "—",
      r.summary || "—",
      fmtCount(r.spread.reads),
      fmtCount(reposts(r)),
      fmtCount(r.spread.interactions),
      r.heavy ? "是" : "否",
    ]),
  };
}

const paras = (text: string): Para[] => text.split(/\n+/).map((t) => t.trim()).filter(Boolean).map((t) => P(t));
const numbered = (heading: string, i: number) => (/^[（(]/.test(heading) ? heading : `（${CN[i] ?? i + 1}）${heading}`);

function masthead(c: ReportContent): Block[] {
  const title = KIND_TITLE[c.kind];
  return [
    { kind: "p", runs: [{ text: "内部资料", font: "hei", size: 16 }], align: "left", line: 30 },
    { kind: "p", runs: [{ text: "" }], line: 20 },
    { kind: "p", runs: [{ text: "西藏文旅舆情", font: "xbs", size: 40, color: "C00000" }], align: "center", line: 60 },
    { kind: "p", runs: [{ text: title, font: "xbs", size: 40, color: "C00000" }], align: "center", line: 60 },
    { kind: "p", runs: [{ text: `（第${c.issueNo}期）`, font: "kai", size: 16 }], align: "center", line: 36, before: 6 },
    { kind: "p", runs: [{ text: `${c.org}　　　　　　${cnDay(c.issueDay)}`, font: "fang", size: 16 }], align: "center", line: 30, border: "red", after: 12 },
  ];
}

function footer(c: ReportContent): Block[] {
  return [
    { kind: "p", runs: [{ text: "" }], line: 28 },
    { kind: "p", runs: [{ text: `报送：${c.recipients}`, font: "fang", size: 14 }], align: "left", line: 26, border: "top", before: 12 },
    { kind: "p", runs: [{ text: `${c.org}　　　　　　${cnDay(c.issueDay)}印发`, font: "fang", size: 14 }], align: "center", line: 26, border: "rule" },
  ];
}

export function reportBlocks(c: ReportContent): Block[] {
  const out: Block[] = [...masthead(c)];
  out.push(...paras(c.lead));
  // 专报的总体态势放在「1.总体态势」下面
  if (c.kind !== "special") for (const t of c.overview) out.push(...paras(t));
  let n = 0;
  const sec = (title: string) => out.push(H1(`${CN[n++]}、${title}`));
  const endDay = c.params.endDay;

  if (c.kind === "daily") {
    sec("负面舆情top");
    const quiet = c.quietRegions.map((r, i): CellValue[] => [c.negatives.length + i + 1, r === "阿里" ? "阿里地区" : r, "-", "-", "-", `${cnDay(endDay, false)}无本地新发文旅相关舆情信息`]);
    out.push(rowTable("daily", c.negatives, quiet));
    sec("正面舆情top");
    out.push(c.positives.length ? rowTable("daily", c.positives) : P("本期未监测到需重点推介的正面舆情。"));
    if (c.topic) {
      sec(c.topic.name);
      out.push(...paras(c.topic.text));
      if (c.topic.rows.length) out.push(rowTable("daily", c.topic.rows));
    }
    sec("重点舆情问题分析");
    if (!c.analysis.length) out.push(P("本期无需重点分析的负面舆情。"));
    c.analysis.forEach((a, i) => {
      out.push(H2(numbered(a.heading, i)));
      out.push(...paras(a.body));
    });
    sec("综合风险研判预判");
    for (const r of c.risks) {
      out.push(H2(r.heading));
      out.push(...paras(r.body));
    }
  } else if (c.kind === "weekly") {
    sec("负面舆情top");
    out.push(c.negatives.length ? rowTable("weekly-neg", c.negatives) : P("本周期未监测到负面舆情。"));
    sec("正面舆情top");
    out.push(c.positives.length ? rowTable("weekly-pos", c.positives) : P("本周期未监测到需重点推介的正面舆情。"));
    if (c.notices.length) {
      sec("政务舆情");
      out.push(rowTable("weekly-pos", c.notices));
    }
    if (c.topic) {
      sec(c.topic.name);
      out.push(...paras(c.topic.text));
      if (c.topic.rows.length) out.push(rowTable("daily", c.topic.rows));
    }
    sec("重点舆情问题分析");
    if (!c.analysis.length) out.push(P("本周期无需重点分析的负面舆情。"));
    c.analysis.forEach((a, i) => {
      out.push(H2(numbered(a.heading, i)));
      out.push(...paras(a.body));
    });
    sec("总结与建议");
    out.push(H2("（一）整体舆情态势"));
    for (const r of c.risks) out.push(...paras(r.body));
    out.push(H2("（二）工作建议"));
    for (const s of c.suggestions) out.push(P(`${s.heading}${s.body}`));
  } else if (c.kind === "monthly") {
    sec("分区域负面舆情热点梳理");
    if (!c.regionHotspots.length) out.push(P("本月各地市未出现需重点关注的负面舆情。"));
    c.regionHotspots.forEach((h, i) => {
      out.push(H2(`（${CN[i]}）${h.region === "阿里" ? "阿里地区" : `${h.region}市`}`));
      h.points.forEach((p, k) => out.push(P(`${k + 1}.${p.replace(/^\d+[.、]\s*/, "")}`)));
    });
    sec("负面舆情归类分析");
    if (!c.analysis.length) out.push(P("本月无需重点分析的负面舆情。"));
    c.analysis.forEach((a, i) => {
      out.push(H2(numbered(a.heading, i)));
      out.push(...paras(a.body));
    });
    sec("本月舆情传播特征研判");
    if (!c.features.length) out.push(P("本月舆情传播平稳，无明显异常传播特征。"));
    c.features.forEach((f, i) => out.push(P(`${i + 1}.${f}`)));
    sec("风险综合研判");
    for (const r of c.risks) out.push(P(`${r.heading}：${r.body}`));
    const month = Number(endDay.slice(5, 7));
    sec(`${month === 12 ? 1 : month + 1}月工作建议`);
    c.suggestions.forEach((s, i) => out.push(P(`${/^\d/.test(s.heading) ? "" : `${i + 1}.`}${s.heading}${s.body}`)));
  } else {
    out.push(H3("1.总体态势"));
    for (const t of c.overview) out.push(...paras(t));
    out.push(H3("2.重点舆情归类分析"));
    out.push(H3("2.1 正面舆情列表"));
    out.push(c.positives.length ? rowTable("special", c.positives) : P("本周期无。"));
    out.push(H3("2.2 负面舆情列表"));
    out.push(c.negatives.length ? rowTable("special", c.negatives) : P("本周期无负面舆情。"));
    const pos = c.analysis.filter((a) => a.heading.startsWith("正面"));
    const neg = c.analysis.filter((a) => !a.heading.startsWith("正面"));
    out.push(H3("2.3 正面舆情"));
    for (const a of pos) out.push(P(`${a.heading.replace(/^正面舆情[：:]?/, "")}${a.heading.replace(/^正面舆情[：:]?/, "") ? "：" : ""}${a.body}`));
    out.push(H3("2.4 负向与风险舆情"));
    for (const a of neg) out.push(P(`${a.heading.replace(/^负向与风险舆情[：:]?/, "")}${a.heading.replace(/^负向与风险舆情[：:]?/, "") ? "：" : ""}${a.body}`));
    out.push(H3("3.舆情研判"));
    for (const r of c.risks) {
      out.push(H3(r.heading));
      out.push(...paras(r.body));
    }
    out.push(H3("4.工作建议"));
    c.suggestions.forEach((s, i) => {
      out.push(H3(`4.${i + 1}${s.heading.replace(/^[一二三四五六七八九十]是|^\d+[.、]/, "").replace(/。$/, "")}`));
      out.push(P(s.body));
    });
  }
  out.push(...footer(c));
  if (c.kind === "special" && c.rows.length) {
    out.push({ kind: "pagebreak" });
    out.push({ kind: "p", runs: [{ text: `附件：${c.params.subject || "官方媒体发布西藏文旅"}稿件明细（${c.rows.length}条）`, font: "hei", size: 16 }], align: "left", after: 6 });
    out.push({
      kind: "p",
      runs: [{ text: "说明：阅读量为平台公开显示的阅读 / 曝光 / 播放量；转载（转发）为社交平台的转发数，新闻和数字报为全网同题转载数；互动量为转发、评论、收藏（及点赞）之和；平台未公开的按 0 计。数据为采集时的数值，点击标题可打开原文核验。", font: "fang", size: 10.5 }],
      indent: false,
      line: 16,
      after: 6,
    });
    out.push(detailTable(c.rows));
  }
  return out;
}

export function reportDocx(c: ReportContent): Buffer {
  return writeDocx(reportBlocks(c), { title: `西藏文旅舆情${KIND_TITLE[c.kind]}（第${c.issueNo}期）`, author: c.org });
}

export function reportFileName(c: Pick<ReportContent, "kind" | "issueNo" | "params">, ext: "docx" | "xlsx"): string {
  const range = c.params.startDay === c.params.endDay ? c.params.endDay : `${c.params.startDay}至${c.params.endDay}`;
  return `西藏文旅舆情监测${REPORT_KIND_TEXT[c.kind]}第${c.issueNo}期（${range}）.${ext}`;
}
