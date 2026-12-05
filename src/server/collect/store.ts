/**
 * 入库：内容（items）按归一化后的链接去重；项目命中（mentions）按「项目 + 内容」唯一。
 *
 * 同一篇报道被多个搜索源搜到时只存一份，后来者只补全缺失字段（摘要、正文、发布时间、互动量）。
 * 转载（不同链接、相同标题）不合并，靠标题指纹在列表里折叠显示。
 */
import { get, nowIso, parseJson, run } from "../db.ts";
import { cleanText, normalizeUrl, sanitizeImageUrl, urlKey } from "../lib/normalize.ts";
import { normText } from "../lib/text.ts";
import { CONTENT_MAX } from "../lib/article.ts";
import type { Metrics, Platform } from "../../shared/types.ts";
import type { RawItem } from "./types.ts";

export type ItemRow = {
  id: number;
  url: string;
  title: string;
  summary: string;
  content: string;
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
};

/** 不需要再抓详情页的平台（内容就在搜索结果里） */
const NO_FETCH_PLATFORMS = new Set<Platform>(["weibo", "douyin", "xhs", "video"]);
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
  return out;
}

export type UpsertResult = { id: number; isNew: boolean; item: ItemRow };

/** runId：首次入库时记下是哪一轮采集带来的（「采集记录 → 查看结果」用）。 */
export function upsertItem(raw: RawItem, source: { id: string; platform: Platform }, runId: number | null = null): UpsertResult | null {
  // 存原始链接（小红书等平台的链接要带 xsec_token 才能打开），去重用归一化后的链接
  const url = raw.url.trim().replace(/#.*$/, "");
  if (!/^https?:\/\//i.test(url) || !/^https?:\/\//i.test(normalizeUrl(url))) return null;
  const key = urlKey(url);
  const title = cleanText(raw.title, 200);
  if (!title) return null;
  const now = nowIso();
  const platform = raw.platform ?? source.platform;
  const summary = cleanText(raw.summary ?? "", 1000);
  const content = (raw.content ?? "").trim().slice(0, CONTENT_MAX);
  const metrics = cleanMetrics(raw.metrics);
  const hasMetrics = Object.keys(metrics).length > 0;
  const publishedAt = raw.publishedAt && !Number.isNaN(Date.parse(raw.publishedAt)) ? new Date(raw.publishedAt).toISOString() : null;

  const existing = get<ItemRow>("SELECT * FROM items WHERE url_key = ?", key);
  if (existing) {
    const fillContent = !existing.content && content.length >= MIN_CONTENT;
    run(
      `UPDATE items SET last_seen_at = ?,
         summary = CASE WHEN summary = '' THEN ? ELSE summary END,
         content = CASE WHEN ? THEN ? ELSE content END,
         content_status = CASE WHEN ? THEN 'ok' ELSE content_status END,
         published_at = COALESCE(published_at, ?),
         site_name = COALESCE(site_name, ?),
         author = COALESCE(author, ?),
         image_url = COALESCE(image_url, ?),
         metrics = CASE WHEN ? THEN ? ELSE metrics END
       WHERE id = ?`,
      now, summary, fillContent ? 1 : 0, content, fillContent ? 1 : 0, publishedAt, raw.siteName ?? null, raw.author ?? null,
      sanitizeImageUrl(raw.imageUrl), hasMetrics ? 1 : 0, JSON.stringify(metrics), existing.id,
    );
    return { id: existing.id, isNew: false, item: get<ItemRow>("SELECT * FROM items WHERE id = ?", existing.id)! };
  }

  const contentStatus = content.length >= MIN_CONTENT ? "ok" : NO_FETCH_PLATFORMS.has(platform) ? "skipped" : "none";
  const r = run(
    `INSERT INTO items (url, url_key, title, summary, content, content_status, author, site_name, platform, source_id, published_at,
       first_seen_at, last_seen_at, title_fp, metrics, image_url, raw, run_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    url, key, title, summary, contentStatus === "ok" ? content : "", contentStatus, cleanText(raw.author ?? "", 80) || null,
    cleanText(raw.siteName ?? "", 60) || null, platform, source.id, publishedAt, now, now, titleFingerprint(title),
    JSON.stringify(metrics), sanitizeImageUrl(raw.imageUrl), JSON.stringify(raw.raw ?? {}).slice(0, 4000), runId,
  );
  return { id: r.lastInsertRowid, isNew: true, item: get<ItemRow>("SELECT * FROM items WHERE id = ?", r.lastInsertRowid)! };
}

/** 新闻类内容命中了项目但没有正文：排队抓详情页。 */
export function queueContentFetch(item: ItemRow): void {
  if (item.content_status === "none") run("UPDATE items SET content_status = 'pending' WHERE id = ? AND content_status = 'none'", item.id);
}

export type MentionInfo = { via: "search" | "feed" | "ingest" | "rematch"; query: string | null; terms: string[]; runId?: number | null };

/**
 * 写入项目命中；已存在返回 null。AI 关闭的项目直接标记为 skipped。
 * 被人工删除（软删除）的命中行仍在表里，INSERT OR IGNORE 不会把它重新加回来。
 */
export function createMention(project: { id: number; aiEnabled: boolean }, item: ItemRow, info: MentionInfo): number | null {
  const now = nowIso();
  const r = run(
    `INSERT OR IGNORE INTO mentions (project_id, item_id, via, query, terms, matched_at, published_at, platform, ai_status, updated_at, run_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    project.id, item.id, info.via, info.query, JSON.stringify(info.terms.slice(0, 10)), now, item.published_at ?? item.first_seen_at,
    item.platform, project.aiEnabled ? "pending" : "skipped", now, info.runId ?? null,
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
