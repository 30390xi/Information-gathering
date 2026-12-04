/**
 * 通用入库管线（profile = generic）。
 *
 * 与资源雷达原有的 persist() 并列：只做清洗、URL 归一、去重、主题分类与中性打分，
 * 不跑任何「白嫖」口径的规则（噪音标题、领取证据、获取方式、价格降级、白嫖 AI 审核与推送）。
 * 用户自定义的信息源和主动搜索结果都走这里，避免被白嫖口径悄悄过滤。
 */
import { all, get, run, tx } from "../db.ts";
import type { RawItem } from "../collectors/types.ts";
import { cleanText, normalizeUrl, sanitizeImageUrl, urlKey } from "../enrich/normalize.ts";
import { classify } from "../enrich/index.ts";
import { extractCodes } from "../enrich/codes.ts";
import { extractPrice } from "../enrich/pricing.ts";
import { resolveDbMergeKey } from "../enrich/alias.ts";
import { categoryForSource, type SourceHints } from "../../shared/source-classification.ts";
import { isCategory, isContentKind, type Category } from "../../shared/taxonomy.ts";
import { getSourceHints } from "../source-settings.ts";
import { getRetention } from "../retention.ts";
import { syncSearchIndex } from "./fts.ts";

export type SourceProfile = "freebie" | "generic";
export const SOURCE_PROFILES: readonly SourceProfile[] = ["freebie", "generic"];

export function isSourceProfile(v: unknown): v is SourceProfile {
  return v === "freebie" || v === "generic";
}

/** 主动搜索结果落库的源：search-<provider>，由监控任务驱动，不进公开时间线。 */
export const SEARCH_SOURCE_PREFIX = "search-";
export function isSearchSource(sourceId: string | null | undefined): boolean {
  return Boolean(sourceId && sourceId.startsWith(SEARCH_SOURCE_PREFIX));
}

export function getSourceProfile(sourceId: string): SourceProfile {
  if (isSearchSource(sourceId)) return "generic";
  const row = get<{ profile: string | null }>("SELECT profile FROM sources WHERE id = ?", sourceId);
  return isSourceProfile(row?.profile) ? row.profile : "freebie";
}

/** 中性综合分：只看新鲜度和标题质量，不掺「免费/福利」信号。 */
export function genericScore(input: { title: string; publishedAt: string | null; nowMs?: number }): number {
  let score = 50;
  const t = input.publishedAt ? Date.parse(input.publishedAt) : NaN;
  if (!Number.isNaN(t)) {
    const days = ((input.nowMs ?? Date.now()) - t) / 86_400_000;
    if (days <= 1) score += 16;
    else if (days <= 3) score += 11;
    else if (days <= 7) score += 6;
    else if (days > 45) score -= 12;
  }
  if (input.title.length < 6) score -= 10;
  return Math.max(0, Math.min(100, Math.round(score)));
}

type Prepared = {
  externalId: string;
  url: string;
  urlKey: string;
  title: string;
  titleKey: string;
  summary: string;
  author: string | null;
  content: string | null;
  category: Category;
  kind: string;
  tags: string[];
  codes: string[];
  price: number | null;
  isFree: boolean;
  score: number;
  expiresAt: string | null;
  publishedAt: string | null;
  imageUrl: string | null;
  raw: unknown;
};

export function prepareGeneric(raw: RawItem, sourceId: string, hints: SourceHints): Prepared | null {
  const title = cleanText(raw.title, 200);
  if (!title) return null;
  const url = normalizeUrl(raw.url);
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const summary = cleanText(raw.summary ?? "", 400);
  const content = raw.content ? cleanText(raw.content, 20_000) : null;
  const guessed = classify(title, summary);
  const hint = raw.categoryHint ?? hints.categoryHint ?? null;
  const proposed: Category = guessed.category === "other" && isCategory(hint) ? hint : guessed.category;
  const category = categoryForSource(sourceId, proposed, hints) as Category;
  const kindHint = raw.kindHint ?? hints.kindHint ?? null;
  const kind = isContentKind(kindHint) && kindHint !== "noise" ? kindHint : "info";
  const priceInfo = extractPrice(title, summary);
  const publishedAt = raw.publishedAt ?? null;
  const tags = [...new Set([...(raw.tags ?? []), ...guessed.tags].map((t) => String(t).trim()).filter(Boolean))].slice(0, 8);
  return {
    externalId: String(raw.externalId || url).slice(0, 500),
    url,
    urlKey: urlKey(url),
    title,
    titleKey: resolveDbMergeKey(title, summary),
    summary,
    author: raw.author ? cleanText(raw.author, 120) : null,
    content,
    category,
    kind,
    tags,
    codes: extractCodes(title, content ?? summary),
    price: priceInfo.price,
    isFree: priceInfo.isFree,
    score: genericScore({ title, publishedAt }),
    expiresAt: raw.expiresAt ?? null,
    publishedAt,
    imageUrl: sanitizeImageUrl(raw.imageUrl, url),
    raw: raw.raw ?? {},
  };
}

export type GenericPersistResult = {
  inserted: number;
  skipped: number;
  /** 新入库（或从主动搜索源「转正」到公开源）的条目，需要跑全量监控匹配 */
  freshIds: number[];
  /** 本批每条输入对应的库内条目 id（已存在的也算），主动搜索用它匹配自己的结果 */
  itemIds: number[];
};

/** 通用入库：已存在则刷新，不存在则插入；URL 已被别的源收录时复用那一条。 */
export function persistGeneric(sourceId: string, items: RawItem[], opts: { cutoffDays?: number } = {}): GenericPersistResult {
  const hints = getSourceHints(sourceId);
  const cutoffDays = opts.cutoffDays ?? Math.max(getRetention().itemDays, 7);
  const cutoffMs = Date.now() - cutoffDays * 86_400_000;
  const now = new Date().toISOString();
  const searchSource = isSearchSource(sourceId);
  let inserted = 0;
  let skipped = 0;
  const freshIds: number[] = [];
  const itemIds: number[] = [];
  const seenIds = new Set<number>();
  const remember = (id: number) => {
    if (!seenIds.has(id)) {
      seenIds.add(id);
      itemIds.push(id);
    }
  };

  tx(() => {
    for (const raw of items) {
      const e = prepareGeneric(raw, sourceId, hints);
      if (!e) {
        skipped += 1;
        continue;
      }
      const existing = get<{ id: number }>("SELECT id FROM items WHERE source_id = ? AND external_id = ?", sourceId, e.externalId);
      if (existing) {
        const params = [e.title, e.titleKey, e.summary, e.author, JSON.stringify(e.tags), e.publishedAt, JSON.stringify(e.raw), now, e.content, e.imageUrl] as const;
        try {
          run(
            `UPDATE items SET url = ?, url_key = ?, title = ?, title_key = ?, summary = ?, author = ?, tags = ?, published_at = COALESCE(?, published_at),
               raw = ?, last_seen_at = ?, content = COALESCE(?, content), image_url = COALESCE(?, image_url) WHERE id = ?`,
            e.url, e.urlKey, ...params, existing.id,
          );
        } catch (err) {
          // 新 URL 已被别的条目占用：保留旧 URL，只刷新其余字段
          if (!/UNIQUE/i.test(String(err))) throw err;
          run(
            `UPDATE items SET title = ?, title_key = ?, summary = ?, author = ?, tags = ?, published_at = COALESCE(?, published_at),
               raw = ?, last_seen_at = ?, content = COALESCE(?, content), image_url = COALESCE(?, image_url) WHERE id = ?`,
            ...params, existing.id,
          );
        }
        remember(existing.id);
        skipped += 1;
        continue;
      }
      const byUrl = get<{ id: number; source_id: string }>("SELECT id, source_id FROM items WHERE url_key = ?", e.urlKey);
      if (byUrl) {
        // 先被某个监控任务搜到、后来公开源也收录了：转正到公开源，让其他人的监控也能匹配到
        if (!searchSource && isSearchSource(byUrl.source_id)) {
          run("UPDATE items SET source_id = ?, external_id = ?, last_seen_at = ? WHERE id = ?", sourceId, e.externalId, now, byUrl.id);
          freshIds.push(byUrl.id);
        }
        remember(byUrl.id);
        skipped += 1;
        continue;
      }
      if (e.publishedAt) {
        const pub = Date.parse(e.publishedAt);
        if (!Number.isNaN(pub) && pub < cutoffMs) {
          skipped += 1;
          continue;
        }
      }
      const status = e.expiresAt && Date.parse(e.expiresAt) < Date.now() ? "expired" : "active";
      const res = run(
        `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, summary, author, category, tags,
           base_score, score, expires_at, published_at, raw, status, ai, obtain, ai_keep, kind, ai_quality, image_url,
           content, codes, price, is_free, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        sourceId, e.externalId, e.url, e.urlKey, e.title, e.titleKey, e.summary, e.author, e.category, JSON.stringify(e.tags),
        e.score, e.score, e.expiresAt, e.publishedAt, JSON.stringify(e.raw), status, e.kind, e.imageUrl,
        e.content, JSON.stringify(e.codes), e.price, e.isFree ? 1 : 0, now, now,
      );
      const id = Number(res.lastInsertRowid);
      inserted += 1;
      freshIds.push(id);
      remember(id);
    }
  });

  // 入库后立刻把新内容补进全文索引，检索与回测不用等后台
  try {
    syncSearchIndex(Math.max(50, inserted + 10));
  } catch (err) {
    console.error("[radar] 同步全文索引失败:", err instanceof Error ? err.message : err);
  }
  return { inserted, skipped, freshIds, itemIds };
}

/** 主动搜索结果对应的源行：按需创建，名字随 provider 标签走。 */
export function ensureSearchSource(providerId: string, label: string): string {
  const id = SEARCH_SOURCE_PREFIX + providerId.replace(/[^a-z0-9-]+/gi, "-").toLowerCase().slice(0, 48);
  run(
    `INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at, profile)
     VALUES (?, ?, 'search', 1, '{}', 86400, ?, 'generic')
     ON CONFLICT(id) DO UPDATE SET name = excluded.name`,
    id,
    `主动搜索 · ${label}`.slice(0, 80),
    new Date().toISOString(),
  );
  return id;
}

/** 某批 URL 在库里对应的条目 id（按 url_key）。 */
export function itemIdsByUrls(urls: string[]): number[] {
  const keys = [...new Set(urls.map((u) => urlKey(normalizeUrl(u))).filter((k) => k.length >= 4))];
  if (!keys.length) return [];
  const out: number[] = [];
  for (let i = 0; i < keys.length; i += 200) {
    const chunk = keys.slice(i, i + 200);
    out.push(...all<{ id: number }>(`SELECT id FROM items WHERE url_key IN (${chunk.map(() => "?").join(",")})`, ...chunk).map((r) => r.id));
  }
  return out;
}
