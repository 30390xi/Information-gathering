/**
 * 通用抽取：把网页列表（CSS 选择器）、JSON 接口（路径 + 字段映射）、RSS/Atom 变成 RawItem。
 * 订阅型信息源和「自定义搜索接口」共用这一套。
 */
import { parse, type HTMLElement } from "node-html-parser";
import type { RawItem } from "./types.ts";
import { asArray, imageOf, linkOf, parseFeed, textOf } from "./feed-parse.ts";
import { cleanText, decodeEntities, parseDate, sanitizeImageUrl } from "../lib/normalize.ts";
import { isPlatform, type Metrics } from "../../shared/types.ts";

/* ------------------------------------------------------------------ *
 * 宽松日期
 * ------------------------------------------------------------------ */

const REL_UNITS: Record<string, number> = {
  秒: 1_000, 分: 60_000, 分钟: 60_000, 小时: 3_600_000, 时: 3_600_000, 天: 86_400_000, 日: 86_400_000, 周: 7 * 86_400_000, 个月: 30 * 86_400_000, 月: 30 * 86_400_000,
  second: 1_000, minute: 60_000, min: 60_000, hour: 3_600_000, hr: 3_600_000, day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000,
};

function at(base: Date, h: number, m: number, dayOffset = 0): Date {
  const d = new Date(base.getTime() + dayOffset * 86_400_000);
  d.setHours(h, m, 0, 0);
  return d;
}

/**
 * 解析网页上常见的时间写法：ISO/RFC、Unix 时间戳、「3 分钟前」「昨天 12:30」「12月1日 10:00」「2026-12-01」
 * 「5 hours ago」等。按服务器本地时区理解没有时区的写法（容器里设 TZ=Asia/Shanghai）。
 */
export function parseLooseDate(input: string | number | null | undefined, now = new Date()): string | null {
  if (input === null || input === undefined) return null;
  if (typeof input === "number") return parseDate(input);
  const s = String(input).trim().replace(/\s+/g, " ");
  if (!s) return null;
  if (/^刚刚|^just now$/i.test(s)) return now.toISOString();
  const rel = /^(\d+)\s*(秒|分钟|分|小时|时|天|日|周|个月|月)\s*前$/.exec(s) ?? /^(\d+)\s*(second|minute|min|hour|hr|day|week|month)s?\s+ago$/i.exec(s);
  if (rel) {
    const unit = REL_UNITS[rel[2]!.toLowerCase()] ?? 0;
    return new Date(now.getTime() - Number(rel[1]) * unit).toISOString();
  }
  const dayWord = /^(今天|昨天|前天|today|yesterday)\s*(\d{1,2}):(\d{2})?/i.exec(s);
  if (dayWord) {
    const offset = /昨天|yesterday/i.test(dayWord[1]!) ? -1 : /前天/.test(dayWord[1]!) ? -2 : 0;
    return at(now, Number(dayWord[2]), Number(dayWord[3] ?? 0), offset).toISOString();
  }
  if (/^(昨天|yesterday)$/i.test(s)) return at(now, 12, 0, -1).toISOString();
  const cn = /^(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日?(?:\s*(\d{1,2}):(\d{2}))?/.exec(s);
  if (cn) {
    const year = cn[1] ? Number(cn[1]) : now.getFullYear();
    const d = new Date(year, Number(cn[2]) - 1, Number(cn[3]), Number(cn[4] ?? 0), Number(cn[5] ?? 0));
    // 没写年份且日期在未来：是去年的
    if (!cn[1] && d.getTime() > now.getTime() + 86_400_000) d.setFullYear(year - 1);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const md = /^(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(s);
  if (md) {
    const d = new Date(now.getFullYear(), Number(md[1]) - 1, Number(md[2]), Number(md[3] ?? 0), Number(md[4] ?? 0));
    if (d.getTime() > now.getTime() + 86_400_000) d.setFullYear(now.getFullYear() - 1);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const ymd = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/.exec(s);
  if (ymd) {
    const d = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), Number(ymd[4] ?? 0), Number(ymd[5] ?? 0));
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return parseDate(s);
}

/* ------------------------------------------------------------------ *
 * URL
 * ------------------------------------------------------------------ */

export function absoluteHttpUrl(href: string | null | undefined, base: string): string | null {
  const raw = String(href ?? "").trim();
  if (!raw || /^(javascript|data|mailto|tel):/i.test(raw)) return null;
  try {
    const u = new URL(raw, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/**
 * 模板替换：{{query}} 填 URL 编码后的搜索词，{{query_raw}} 填原文，
 * {{query_json}} 填 JSON 字符串转义后的原文（用于 POST 的 JSON 请求体）。
 */
export function fillTemplate(template: string, query: string): string {
  return template
    .replace(/\{\{\s*query\s*\}\}/g, encodeURIComponent(query))
    .replace(/\{\{\s*query_raw\s*\}\}/g, query)
    .replace(/\{\{\s*query_json\s*\}\}/g, JSON.stringify(query).slice(1, -1));
}

/* ------------------------------------------------------------------ *
 * HTML 列表
 * ------------------------------------------------------------------ */

export type HtmlListSpec = {
  /** 每条内容的容器，例如 `ul.news > li` */
  itemSelector: string;
  /** 标题（在容器内找）；留空用链接文字或容器文字 */
  titleSelector?: string;
  /** 链接；留空找容器内第一个 a[href]（容器本身是 a 时用它） */
  linkSelector?: string;
  summarySelector?: string;
  timeSelector?: string;
  /** 时间取哪个属性（如 datetime / title）；留空取文字 */
  timeAttr?: string;
  authorSelector?: string;
  siteSelector?: string;
  imageSelector?: string;
  limit?: number;
};

function pick(el: HTMLElement, selector: string | undefined): HTMLElement | null {
  if (!selector?.trim()) return null;
  try {
    return el.querySelector(selector.trim());
  } catch {
    throw new Error(`选择器无效：${selector}`);
  }
}

function textIn(el: HTMLElement | null): string {
  return el ? cleanText(el.textContent, 400) : "";
}

export function extractHtmlList(html: string, spec: HtmlListSpec, baseUrl: string): RawItem[] {
  if (!spec.itemSelector?.trim()) throw new Error("缺少条目选择器 itemSelector");
  const root = parse(html, { comment: false, blockTextElements: { script: false, style: false, noscript: false } });
  let nodes: HTMLElement[];
  try {
    nodes = root.querySelectorAll(spec.itemSelector.trim());
  } catch {
    throw new Error(`条目选择器无效：${spec.itemSelector}`);
  }
  const limit = Math.min(Math.max(Number(spec.limit) || 30, 1), 100);
  const out: RawItem[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    if (out.length >= limit) break;
    const linkEl = pick(node, spec.linkSelector) ?? (node.tagName === "A" ? node : node.querySelector("a[href]"));
    const url = absoluteHttpUrl(linkEl?.getAttribute("href"), baseUrl);
    if (!url || seen.has(url)) continue;
    const titleEl = pick(node, spec.titleSelector);
    const title = textIn(titleEl) || cleanText(linkEl?.getAttribute("title") ?? "", 200) || textIn(linkEl) || textIn(node);
    if (!title) continue;
    seen.add(url);
    const timeEl = pick(node, spec.timeSelector);
    const timeRaw = timeEl ? (spec.timeAttr ? timeEl.getAttribute(spec.timeAttr) ?? "" : timeEl.textContent) : "";
    const imgEl = pick(node, spec.imageSelector) ?? (spec.imageSelector ? null : node.querySelector("img"));
    const image = imgEl ? imgEl.getAttribute("data-src") ?? imgEl.getAttribute("src") ?? null : null;
    out.push({
      url,
      title: title.slice(0, 200),
      summary: textIn(pick(node, spec.summarySelector)) || null,
      author: textIn(pick(node, spec.authorSelector)) || null,
      siteName: textIn(pick(node, spec.siteSelector)) || null,
      publishedAt: parseLooseDate(timeRaw),
      imageUrl: sanitizeImageUrl(image, baseUrl),
      raw: { via: "html" },
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * JSON 列表
 * ------------------------------------------------------------------ */

export const JSON_FIELDS = [
  "title", "url", "summary", "content", "publishedAt", "author", "siteName", "imageUrl", "platform",
  "likes", "comments", "shares", "views", "id",
] as const;
export type JsonField = (typeof JSON_FIELDS)[number];

export type JsonListSpec = {
  /** 结果数组的路径，如 data.list；留空自动找第一个对象数组 */
  listPath?: string;
  /** 字段映射：值是条目内的点路径，或含 {字段} 的模板（如 https://site/item/{id}） */
  fieldMap: Partial<Record<JsonField, string>>;
  limit?: number;
};

export function dig(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split(".").filter(Boolean)) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) && /^\d+$/.test(seg) ? cur[Number(seg)] : (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export function firstObjectArray(obj: unknown, depth = 0): unknown[] | null {
  if (depth > 4 || obj === null || typeof obj !== "object") return null;
  if (Array.isArray(obj)) return obj.some((x) => x && typeof x === "object" && !Array.isArray(x)) ? obj : null;
  for (const v of Object.values(obj as Record<string, unknown>)) {
    const hit = firstObjectArray(v, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function takeField(item: Record<string, unknown>, spec: string | undefined): string {
  if (!spec?.trim()) return "";
  if (spec.includes("{")) {
    return spec.replace(/\{([^}]+)\}/g, (_m, path: string) => {
      const v = dig(item, path.trim());
      return v == null ? "" : String(Array.isArray(v) ? v[0] : v);
    });
  }
  const v = dig(item, spec.trim());
  if (v == null) return "";
  if (Array.isArray(v)) return v.length ? String(v[0]) : "";
  return typeof v === "object" ? "" : String(v);
}

export function extractJsonList(data: unknown, spec: JsonListSpec, baseUrl: string): RawItem[] {
  const list = spec.listPath?.trim() ? dig(data, spec.listPath.trim()) : firstObjectArray(data);
  if (!Array.isArray(list)) throw new Error(spec.listPath ? `listPath「${spec.listPath}」不是数组` : "响应里没找到结果数组，请填写 listPath");
  const map = spec.fieldMap ?? {};
  if (!map.title || !map.url) throw new Error("字段映射至少要有 title 和 url");
  const limit = Math.min(Math.max(Number(spec.limit) || 30, 1), 100);
  const out: RawItem[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (out.length >= limit) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const url = absoluteHttpUrl(takeField(item, map.url), baseUrl);
    const title = cleanText(takeField(item, map.title), 200);
    if (!url || !title || seen.has(url)) continue;
    seen.add(url);
    const published = takeField(item, map.publishedAt);
    const metrics: Metrics = {};
    for (const key of ["likes", "comments", "shares", "views"] as const) {
      const n = Number(takeField(item, map[key]));
      if (map[key] && Number.isFinite(n) && n >= 0) metrics[key] = Math.round(n);
    }
    const platform = takeField(item, map.platform).trim().toLowerCase();
    out.push({
      url,
      title,
      summary: cleanText(takeField(item, map.summary), 600) || null,
      content: map.content ? cleanText(takeField(item, map.content), 20_000) || null : null,
      author: cleanText(takeField(item, map.author), 120) || null,
      siteName: cleanText(takeField(item, map.siteName), 80) || null,
      publishedAt: /^\d{10,13}$/.test(published) ? parseDate(published) : parseLooseDate(published),
      imageUrl: sanitizeImageUrl(takeField(item, map.imageUrl), baseUrl),
      platform: isPlatform(platform) ? platform : undefined,
      metrics,
      raw: { via: "json", id: takeField(item, map.id) || undefined },
    });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * RSS / Atom
 * ------------------------------------------------------------------ */

export function feedToRawItems(xml: string, opts: { limit: number; baseUrl?: string }): RawItem[] {
  const parsed = parseFeed(xml);
  const out: RawItem[] = [];
  for (const it of parsed.items) {
    if (out.length >= opts.limit) break;
    const title = cleanText(textOf(it.title), 200);
    const link = absoluteHttpUrl(linkOf(it.link) || textOf(it.guid) || textOf(it.id), opts.baseUrl ?? "https://invalid.local/");
    if (!title || !link) continue;
    // 很多 feed 把 HTML 转义成实体塞进 description（&lt;p&gt;…），先解码再去标签，否则摘要里会留下字面量标签
    const rawSummary = decodeEntities(textOf(it.description) || textOf(it.summary) || textOf(it["content:encoded"]) || textOf(it.content));
    const author = textOf(it.author) || textOf(it["dc:creator"]) || textOf((asArray(it.author as unknown[])[0] as Record<string, unknown> | undefined)?.name);
    out.push({
      url: link,
      title,
      summary: cleanText(rawSummary, 400) || null,
      author: author ? cleanText(author, 120) : null,
      publishedAt: parseDate(textOf(it.pubDate) || textOf(it.published) || textOf(it.updated) || textOf(it["dc:date"])),
      imageUrl: imageOf(it, rawSummary, link),
      raw: { via: "rss" },
    });
  }
  return out;
}
