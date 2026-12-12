/**
 * 入库：内容（items）按归一化后的链接去重；项目命中（mentions）按「项目 + 内容」唯一。
 *
 * 同一篇报道被多个搜索源搜到时只存一份，后来者只补全缺失字段（摘要、正文、发布时间、互动量）。
 * 转载（不同链接、相同标题）不合并，靠标题指纹在列表里折叠显示。
 * 正文和原始数据存在 item_bodies 里（数据多时内容表的扫描快得多），用 getItemWithContent / SELECT_ITEM_WITH_BODY 一起读。
 */
import { randomUUID } from "node:crypto";
import { get, nowIso, parseJson, run, tx } from "../db.ts";
import { cleanText, normalizeUrl, sanitizeImageUrl, urlKey } from "../lib/normalize.ts";
import { normText } from "../lib/text.ts";
import { CONTENT_MAX } from "../lib/article.ts";
import type { ItemComment, Metrics, Platform } from "../../shared/types.ts";
import type { RawItem } from "./types.ts";
import { platformOfUrl } from "./search/deepseek.ts";

export type ItemRow = {
  id: number;
  url: string;
  title: string;
  summary: string;
  content_status: string;
  content_attempts: number;
  author: string | null;
  site_name: string | null;
  platform: string;
  source_id: string;
  published_at: string | null;
  first_seen_at: string;
  title_fp: string;
  metrics: string;
  image_url: string | null;
  run_id: number | null;
  section: string | null;
};

/** 带正文的内容（正文存在 item_bodies 里） */
export type ItemWithContent = ItemRow & { content: string };

export const SELECT_ITEM_WITH_BODY = "SELECT i.*, COALESCE(b.content, '') AS content FROM items i LEFT JOIN item_bodies b ON b.item_id = i.id";

export function getItemWithContent(id: number): ItemWithContent | undefined {
  return get<ItemWithContent>(`${SELECT_ITEM_WITH_BODY} WHERE i.id = ?`, id);
}

/** 这些链接里还没入库的（按归一化后的链接比较） */
export function unseenUrls(urls: string[]): string[] {
  return urls.filter((u) => !get("SELECT 1 AS x FROM items WHERE url_key = ?", urlKey(u.trim().replace(/#.*$/, ""))));
}

/** 整理采集器带回的热门评论：去空、限长，最多 20 条，按点赞从高到低 */
export function cleanComments(input: unknown): ItemComment[] {
  if (!Array.isArray(input)) return [];
  const out: ItemComment[] = [];
  for (const v of input) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    const text = cleanText(typeof o.text === "string" ? o.text : "", 300);
    if (!text) continue;
    const likes = Number(o.likes);
    out.push({
      text,
      likes: Number.isFinite(likes) && likes >= 0 ? Math.round(likes) : null,
      author: cleanText(typeof o.author === "string" ? o.author : "", 40) || null,
      ip: cleanText(typeof o.ip === "string" ? o.ip : "", 20) || null,
    });
  }
  return out.sort((a, b) => (b.likes ?? -1) - (a.likes ?? -1)).slice(0, 20);
}

export function saveItemComments(itemId: number, comments: ItemComment[]): void {
  run(
    "INSERT INTO item_bodies (item_id, comments) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET comments = excluded.comments",
    itemId,
    JSON.stringify(comments),
  );
}

export function getItemComments(itemId: number): ItemComment[] {
  return parseJson<ItemComment[]>(get<{ comments: string }>("SELECT comments FROM item_bodies WHERE item_id = ?", itemId)?.comments ?? "[]", []);
}

/** 写正文（不传 raw 时保留原来的原始数据） */
export function saveItemContent(itemId: number, content: string, raw?: string): void {
  run(
    `INSERT INTO item_bodies (item_id, content, raw) VALUES (?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET content = excluded.content${raw === undefined ? "" : ", raw = excluded.raw"}`,
    itemId,
    content,
    raw ?? "{}",
  );
}

/**
 * 没有链接的内容（手动补录时只贴了标题和正文）：链接存空字符串，去重键用随机的 manual:…，每次都是新内容。
 * 界面上没有链接的不显示「打开原文」。
 */
export function insertItemWithoutUrl(raw: Omit<RawItem, "url">, source: { id: string; platform: Platform }): ItemWithContent {
  const title = cleanText(raw.title, 200);
  if (!title) throw new Error("请填写标题");
  const now = nowIso();
  const content = (raw.content ?? "").trim().slice(0, CONTENT_MAX);
  const publishedAt = raw.publishedAt && !Number.isNaN(Date.parse(raw.publishedAt)) ? new Date(raw.publishedAt).toISOString() : null;
  const id = tx(() => {
    const r = run(
      `INSERT INTO items (url, url_key, title, summary, content_status, author, site_name, platform, source_id, published_at,
         first_seen_at, last_seen_at, title_fp, metrics, image_url, run_id)
       VALUES ('', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', NULL, NULL)`,
      `manual:${randomUUID()}`, title, cleanText(raw.summary ?? "", 1000), content ? "ok" : "skipped",
      cleanText(raw.author ?? "", 80) || null, cleanText(raw.siteName ?? "", 60) || null, raw.platform ?? source.platform, source.id,
      publishedAt, now, now, titleFingerprint(title),
    );
    if (content) saveItemContent(r.lastInsertRowid, content, "{}");
    return r.lastInsertRowid;
  });
  return getItemWithContent(id)!;
}

/** 不需要再抓详情页的平台：内容就在搜索结果里（点评），或者服务器打不开详情页（投诉要登录） */
export const NO_FETCH_PLATFORMS = new Set<Platform>(["weibo", "douyin", "xhs", "kuaishou", "channels", "video", "review", "complaint"]);

/** 这些平台的源采到的链接按域名重新认平台（360 新闻搜到的可能是公众号、头条号、百家号、数字报……） */
const GENERIC_PLATFORMS = new Set<Platform>(["news", "web", "other"]);

const MIN_CONTENT = 80;

/** 标题指纹：去掉「_四川在线」「- 网易」这类站名后缀和标点，取前 40 字；太短的标题不参与折叠。 */
export function titleFingerprint(title: string): string {
  let t = normText(title);
  t = t.replace(/\s*[_|｜\-—–]\s*[^_|｜\-—–]{2,16}$/u, "");
  t = t.replace(/[^\p{L}\p{N}]/gu, "");
  return t.length >= 8 ? t.slice(0, 40) : "";
}

function cleanMetrics(m: Metrics | undefined): Metrics {
  const out: Metrics = {};
  if (!m) return out;
  for (const k of ["likes", "comments", "shares", "views", "collects"] as const) {
    const v = m[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = Math.round(v);
  }
  // 点评的游客打分：1–5，可能有半分
  const r = m.rating;
  if (typeof r === "number" && Number.isFinite(r) && r > 0 && r <= 5) out.rating = Math.round(r * 10) / 10;
  return out;
}

export type UpsertResult = { id: number; isNew: boolean; item: ItemWithContent };

/** runId：首次入库时记下是哪一轮采集带来的（「采集记录 → 查看结果」用）。 */
export function upsertItem(raw: RawItem, source: { id: string; platform: Platform }, runId: number | null = null): UpsertResult | null {
  // 存原始链接（小红书等平台的链接要带 xsec_token 才能打开），去重用归一化后的链接
  const url = raw.url.trim().replace(/#.*$/, "");
  if (!/^https?:\/\//i.test(url) || !/^https?:\/\//i.test(normalizeUrl(url))) return null;
  const key = urlKey(url);
  const title = cleanText(raw.title, 200);
  if (!title) return null;
  const now = nowIso();
  // 平台以采集到的为准；通用的新闻、网页源按链接认平台（公众号文章、头条号、百家号、数字报……分别归类）
  // 360 新闻等搜索源给的平台都是「新闻」：通用平台一律再按链接认一次（网易号、百家号、数字报、公众号……）
  const given = raw.platform ?? source.platform;
  const guess = GENERIC_PLATFORMS.has(given) ? platformOfUrl(url) : "news";
  const platform = guess !== "news" ? guess : given;
  const summary = cleanText(raw.summary ?? "", 1000);
  const content = (raw.content ?? "").trim().slice(0, CONTENT_MAX);
  const metrics = cleanMetrics(raw.metrics);
  const hasMetrics = Object.keys(metrics).length > 0;
  const publishedAt = raw.publishedAt && !Number.isNaN(Date.parse(raw.publishedAt)) ? new Date(raw.publishedAt).toISOString() : null;
  const section = cleanText(raw.section ?? "", 40) || null;

  const existing = get<ItemWithContent>(`${SELECT_ITEM_WITH_BODY} WHERE i.url_key = ?`, key);
  if (existing) {
    const fillContent = !existing.content && content.length >= MIN_CONTENT;
    tx(() => {
      run(
        `UPDATE items SET last_seen_at = ?,
           summary = CASE WHEN summary = '' THEN ? ELSE summary END,
           content_status = CASE WHEN ? THEN 'ok' ELSE content_status END,
           published_at = COALESCE(published_at, ?),
           site_name = COALESCE(site_name, ?),
           author = COALESCE(author, ?),
           image_url = COALESCE(image_url, ?),
           section = COALESCE(section, ?),
           metrics = CASE WHEN ? THEN ? ELSE metrics END,
           metrics_at = CASE WHEN ? THEN ? ELSE metrics_at END,
           tags_v = CASE WHEN ? THEN 0 ELSE tags_v END
         WHERE id = ?`,
        now, summary, fillContent ? 1 : 0, publishedAt, raw.siteName ?? null, raw.author ?? null,
        sanitizeImageUrl(raw.imageUrl), section, hasMetrics ? 1 : 0, JSON.stringify(metrics), hasMetrics ? 1 : 0, now, fillContent ? 1 : 0, existing.id,
      );
      if (fillContent) saveItemContent(existing.id, content);
      // 再次采集时带了评论（比如采集器这次打开了详情页）：换成最新的
      const comments = cleanComments(raw.comments);
      if (comments.length) saveItemComments(existing.id, comments);
    });
    return { id: existing.id, isNew: false, item: getItemWithContent(existing.id)! };
  }

  const contentStatus = content.length >= MIN_CONTENT ? "ok" : NO_FETCH_PLATFORMS.has(platform) ? "skipped" : "none";
  const rawJson = JSON.stringify(raw.raw ?? {}).slice(0, 4000);
  const id = tx(() => {
    const r = run(
      `INSERT INTO items (url, url_key, title, summary, content_status, author, site_name, platform, source_id, published_at,
         first_seen_at, last_seen_at, title_fp, metrics, image_url, run_id, section, metrics_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      url, key, title, summary, contentStatus, cleanText(raw.author ?? "", 80) || null,
      // 点评的标题是点评开头一句，不同游客常常写得一样（「风景很美，值得一去」），不参与转载折叠
      cleanText(raw.siteName ?? "", 60) || null, platform, source.id, publishedAt, now, now, platform === "review" ? "" : titleFingerprint(title),
      JSON.stringify(metrics), sanitizeImageUrl(raw.imageUrl), runId, section, hasMetrics ? now : null,
    );
    const body = contentStatus === "ok" ? content : "";
    if (body || rawJson !== "{}") saveItemContent(r.lastInsertRowid, body, rawJson);
    const comments = cleanComments(raw.comments);
    if (comments.length) saveItemComments(r.lastInsertRowid, comments);
    return r.lastInsertRowid;
  });
  return { id, isNew: true, item: getItemWithContent(id)! };
}

/** 新闻类内容命中了项目但没有正文：排队抓详情页。 */
export function queueContentFetch(item: ItemRow): void {
  if (item.content_status === "none") run("UPDATE items SET content_status = 'pending' WHERE id = ? AND content_status = 'none'", item.id);
}

export type MentionInfo = { via: "search" | "feed" | "ingest" | "rematch" | "manual" | "page"; query: string | null; terms: string[]; runId?: number | null };

/**
 * 写入项目命中；已存在返回 null。AI 关闭的项目直接标记为 skipped。
 * 被人工删除（软删除）的命中行仍在表里，INSERT OR IGNORE 不会把它重新加回来。
 */
export function createMention(project: { id: number; aiEnabled: boolean }, item: ItemRow, info: MentionInfo): number | null {
  const now = nowIso();
  // 标题指纹、来源冗余存一份：转载折叠、按来源筛选与统计不用再关联内容表
  const r = run(
    `INSERT OR IGNORE INTO mentions (project_id, item_id, via, query, terms, matched_at, published_at, platform, ai_status, updated_at, run_id, title_fp, source_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    project.id, item.id, info.via, info.query, JSON.stringify(info.terms.slice(0, 10)), now, item.published_at ?? item.first_seen_at,
    item.platform, project.aiEnabled ? "pending" : "skipped", now, info.runId ?? null, item.title_fp, item.source_id,
  );
  return r.changes ? r.lastInsertRowid : null;
}

/** 内容的发布时间后来补上了（例如抓正文时从页面 meta 里拿到），同步到命中记录用于排序。 */
export function syncMentionTimes(itemId: number): void {
  const item = get<{ published_at: string | null; first_seen_at: string }>("SELECT published_at, first_seen_at FROM items WHERE id = ?", itemId);
  if (!item) return;
  run("UPDATE mentions SET published_at = ? WHERE item_id = ?", item.published_at ?? item.first_seen_at, itemId);
}

export function itemMetrics(row: { metrics: string }): Metrics {
  return parseJson<Metrics>(row.metrics, {});
}
