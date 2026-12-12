/**
 * 导入数据：把采购的舆情系统（识微、清博等）或其它渠道导出的 Excel / CSV 导进来。
 *
 * 按表头认列（标题、链接、发布时间、来源、作者 / 账号、平台、正文、摘要、阅读 / 浏览 / 曝光 / 播放量、点赞、评论、转发 / 转载、收藏、情感），
 * 认不出的列忽略。导入的内容和采集到的一样去重、匹配项目、标注地市和发布媒体；
 * 表里带了情感（正面 / 中性 / 负面）时可以直接采用，不再送 AI 研判。历史数据（例如 1 月 1 日以来的官方媒体稿件）可以这样一次补齐。
 */
import { run } from "../db.ts";
import { readXlsx } from "../lib/xlsx.ts";
import { isPlatform, type Metrics, type Platform } from "../../shared/types.ts";
import { ingestItems } from "./runner.ts";
import { platformOfUrl } from "./search/deepseek.ts";
import type { RawItem } from "./types.ts";

export type ImportField = "title" | "url" | "publishedAt" | "siteName" | "author" | "platform" | "content" | "summary" | "views" | "likes" | "comments" | "shares" | "collects" | "sentiment";

const FIELD_RE: [ImportField, RegExp][] = [
  ["url", /^(原文)?(链接|网址|地址|url|link)$|原文链接|文章链接|详情链接/i],
  ["title", /^(文章|内容|稿件)?标题$|^title$/i],
  ["publishedAt", /发布时间|发文时间|发布日期|刊播时间|^时间$|^日期$|publish/i],
  ["siteName", /^(来源|来源网站|媒体|媒体名称|站点|网站|信源|发布媒体|网站名称|来源名称)$/],
  ["author", /作者|账号|发布者|博主|用户名|昵称|发布账号|发布人/],
  ["platform", /平台|媒体类型|信源类型|渠道|数据来源类型|^类型$/],
  ["content", /^(正文|全文|内容|原文|文章内容)$/],
  ["summary", /摘要|概要|内容要点|简介/],
  ["views", /阅读|浏览|曝光|播放|观看/],
  ["likes", /点赞|赞数|^赞$/],
  ["comments", /评论/],
  ["shares", /转发|转载|分享/],
  ["collects", /收藏/],
  ["sentiment", /情感|倾向|调性|属性|正负面/],
];

export function detectColumns(header: string[]): Partial<Record<ImportField, number>> {
  const out: Partial<Record<ImportField, number>> = {};
  header.forEach((h, i) => {
    const name = String(h ?? "").replace(/\s+/g, "").replace(/[（(].*?[)）]/g, "");
    if (!name) return;
    for (const [field, re] of FIELD_RE) {
      if (out[field] === undefined && re.test(name)) {
        out[field] = i;
        return;
      }
    }
  });
  return out;
}

/** 「1.2万」「3,456」「10w+」→ 数字 */
export function parseNumber(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
  const s = String(v ?? "").trim().toLowerCase().replace(/,/g, "").replace(/\+$/, "");
  if (!s || s === "-") return undefined;
  const m = /^([\d.]+)\s*(万|w|亿|k)?$/.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] === "亿" ? 1e8 : m[2] === "万" || m[2] === "w" ? 1e4 : m[2] === "k" ? 1e3 : 1);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

const PLATFORM_WORDS: [RegExp, Platform][] = [
  [/视频号/, "channels"],
  [/微博/, "weibo"],
  [/微信|公众号/, "wechat"],
  [/抖音/, "douyin"],
  [/小红书/, "xhs"],
  [/快手/, "kuaishou"],
  [/头条|西瓜/, "toutiao"],
  [/百家号|搜狐号|网易号|企鹅号|大风号|大鱼号|自媒体/, "selfmedia"],
  [/数字报|报刊|平媒|电子报|报纸/, "paper"],
  [/客户端|app/i, "app"],
  [/问答|知乎|留言板/, "qa"],
  [/投诉/, "complaint"],
  [/论坛|贴吧|社区/, "forum"],
  [/视频|b站|bilibili/i, "video"],
  [/新闻|网站|网页|门户/, "news"],
];

export function platformFromText(text: string, url: string): Platform {
  const t = text.trim();
  if (isPlatform(t)) return t;
  for (const [re, p] of PLATFORM_WORDS) if (re.test(t)) return p;
  return url ? platformOfUrl(url) : "news";
}

/** 时间：Excel 日期序列号、「2026-12-09 10:30」「2026/12/9」「2026年12月9日」；没写时区按北京时间 */
export function parseImportTime(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    // Excel 序列号（1900 日期系统），按北京时间
    const ms = Math.round((Number(s) - 25569) * 86_400_000) - 8 * 3_600_000;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const m = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})日?(?:[\sT]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (!m) return null;
  const p2 = (x: string | undefined) => String(x ?? "0").padStart(2, "0");
  const t = Date.parse(`${m[1]}-${p2(m[2])}-${p2(m[3])}T${p2(m[4])}:${p2(m[5])}:${p2(m[6])}+08:00`);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const SENTIMENT_SCORE: [RegExp, number][] = [
  [/负|差评|消极/, 1],
  [/正|好评|积极/, 5],
  [/中|一般/, 3],
];

export type ParsedImport = { columns: Partial<Record<ImportField, number>>; header: string[]; items: (RawItem & { sentimentScore: number | null })[]; skipped: number };

/** CSV：处理引号、逗号、换行；先按 UTF-8 解，不是 UTF-8 的按 GB18030（Excel 另存的中文 CSV 常常是 GBK） */
export function parseCsv(buf: Buffer): string[][] {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    text = new TextDecoder("gb18030").decode(buf);
  }
  text = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

export function parseImportFile(buf: Buffer, fileName: string): ParsedImport {
  let rows: string[][];
  if (/\.xlsx$/i.test(fileName)) {
    const sheets = readXlsx(buf);
    rows = sheets.find((s) => s.rows.length > 1)?.rows ?? [];
  } else if (/\.csv$/i.test(fileName)) rows = parseCsv(buf);
  else throw new Error("只支持 .xlsx 和 .csv 文件（.xls 请先另存为 .xlsx）");
  let headerRow = -1;
  let columns: Partial<Record<ImportField, number>> = {};
  for (let i = 0; i < Math.min(rows.length, 6); i += 1) {
    const c = detectColumns(rows[i] ?? []);
    if (c.title !== undefined && (c.url !== undefined || c.publishedAt !== undefined)) {
      headerRow = i;
      columns = c;
      break;
    }
  }
  if (headerRow < 0) throw new Error("没有找到表头：表格里至少要有「标题」和「链接」（或「发布时间」）两列");
  const header = rows[headerRow] ?? [];
  const items: ParsedImport["items"] = [];
  let skipped = 0;
  // 导出的表格为防公式注入，= + - @ 开头的格子前面加了「'」，导回来时去掉
  const cell = (r: string[], f: ImportField) => (columns[f] === undefined ? "" : String(r[columns[f]!] ?? "").trim().replace(/^'(?=[=+\-@])/, ""));
  for (const r of rows.slice(headerRow + 1)) {
    const title = cell(r, "title");
    const url = cell(r, "url");
    if (!title || (url && !/^https?:\/\//i.test(url))) {
      if (r.some((x) => String(x ?? "").trim())) skipped += 1;
      continue;
    }
    const metrics: Metrics = {};
    for (const k of ["views", "likes", "comments", "shares", "collects"] as const) {
      const n = parseNumber(cell(r, k));
      if (n !== undefined) metrics[k] = n;
    }
    const sentimentText = cell(r, "sentiment");
    const score = sentimentText ? SENTIMENT_SCORE.find(([re]) => re.test(sentimentText))?.[1] ?? null : null;
    items.push({
      url,
      title: title.slice(0, 200),
      summary: cell(r, "summary") || null,
      content: cell(r, "content") || null,
      author: cell(r, "author") || null,
      siteName: cell(r, "siteName") || null,
      publishedAt: parseImportTime(cell(r, "publishedAt")),
      platform: platformFromText(cell(r, "platform"), url),
      metrics,
      raw: { via: "import", file: fileName.slice(0, 80) },
      sentimentScore: score,
    });
  }
  return { columns, header, items, skipped };
}

export type ImportResult = { total: number; withoutUrl: number; inserted: number; matched: number; blocked: number; skipped: number; sentimentApplied: number; runId: number };

/**
 * 导入：有链接的按链接去重入库；选了项目的直接收进这个项目（表里的数据已由采购的系统按关键词筛过），没选的按各项目关键词匹配；
 * 没有链接的跳过（报告要求可核验）。
 * useSentiment：表里带了情感的，直接作为研判结论（AI 不再研判这些条目），人工校正照样可以改。
 */
export function importItems(parsed: ParsedImport, opts: { projectId: number | null; useSentiment: boolean }): ImportResult {
  const withUrl = parsed.items.filter((it) => it.url);
  const r = ingestItems({ sourceId: "import", projectId: opts.projectId, query: null, anchored: opts.projectId !== null, items: withUrl.map(({ sentimentScore: _s, ...it }) => it) });
  let applied = 0;
  if (opts.useSentiment) {
    for (const it of withUrl) {
      if (it.sentimentScore === null) continue;
      applied += run(
        `UPDATE mentions SET ai_status = 'done', relevant = 1, sentiment = ?, ai_model = '导入数据', ai_at = ?, ai_error = NULL, updated_at = ?
          WHERE run_id = ? AND ai_status = 'pending' AND item_id = (SELECT id FROM items WHERE url = ?)`,
        it.sentimentScore, new Date().toISOString(), new Date().toISOString(), r.runId, it.url.trim().replace(/#.*$/, ""),
      ).changes;
    }
  }
  return { total: parsed.items.length, withoutUrl: parsed.items.length - withUrl.length, inserted: r.inserted, matched: r.matched, blocked: r.blocked, skipped: parsed.skipped, sentimentApplied: applied, runId: r.runId };
}
