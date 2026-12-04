/**
 * 主动搜索源：监控任务按关键词定时去这些地方搜。
 *
 * 内置源都是免登录、实测可用的公开接口（2026-12 验证）：
 *   - Google 新闻 RSS（中文 / 英文版）、Bing 新闻 RSS（不带 mkt 参数才返回 RSS）
 *   - Hacker News（Algolia 搜索 API）、GitHub 仓库搜索
 *   - B 站视频搜索（wbi 签名，免登录）、微博搜索（需在「Cookie 托管」配置 weibo 登录态）
 * 另外，「外部检索」里启用的插件（SearXNG、PanSou、Stack Exchange、维基百科、自定义 JSON/RSS/网页源等）
 * 都能以 external:<id> 的形式被选作主动搜索源。
 *
 * Reddit 搜索接口对无 OAuth 的请求返回 403/429，故不内置。
 */
import type { RawItem } from "../collectors/types.ts";
import type { HttpClient } from "../http.ts";
import type { RadarProviderInfo } from "../../shared/radar-types.ts";
import { biliCollector } from "../collectors/bili.ts";
import { weiboCollector } from "../collectors/weibo.ts";
import { parseFeed, textOf, linkOf } from "../collectors/rss.ts";
import { getCookieSettings } from "../cookie-store.ts";
import { config, isPublicSite } from "../config.ts";
import { cleanText, parseDate, sanitizeImageUrl } from "../enrich/normalize.ts";
import { listProviders as listExternalProviders } from "../external/index.ts";
import { hostKeyOf } from "./pool.ts";

export type SearchContext = { query: string; limit: number; http: HttpClient; log: (m: string) => void };

export type RadarProvider = {
  info: RadarProviderInfo;
  hostKey: string;
  hostGapMs: number;
  search(ctx: SearchContext): Promise<RawItem[]>;
};

function stripPublisher(title: string, publisher: string): string {
  const suffix = ` - ${publisher}`;
  return publisher && title.endsWith(suffix) ? title.slice(0, -suffix.length).trim() : title;
}

function googleNews(id: string, label: string, edition: string, description: string): RadarProvider {
  return {
    info: { id, label, description, group: "news", available: true, reason: null, minIntervalSec: 600, personalAllowed: true },
    hostKey: "news.google.com",
    hostGapMs: 4_000,
    async search({ query, limit, http }) {
      const res = await http.text(`https://news.google.com/rss/search?q=${encodeURIComponent(query)}&${edition}`);
      if (res.status !== 200) throw new Error(`Google 新闻返回 HTTP ${res.status}`);
      const out: RawItem[] = [];
      for (const it of parseFeed(res.body).items) {
        if (out.length >= limit) break;
        const publisher = textOf(it.source).trim();
        const title = stripPublisher(cleanText(textOf(it.title), 220), publisher);
        const url = linkOf(it.link) || textOf(it.guid);
        if (!title || !/^https?:/i.test(url)) continue;
        out.push({
          externalId: textOf(it.guid) || url,
          url,
          title,
          summary: null,
          author: publisher || null,
          publishedAt: parseDate(textOf(it.pubDate)),
          tags: [id],
          raw: { provider: id, query },
        });
      }
      return out;
    },
  };
}

/** Bing 的 RSS 链接是 apiclick 跳转，原文地址在 url 参数里。 */
export function unwrapBingLink(link: string): string {
  try {
    const u = new URL(link);
    if (/bing\.com$/i.test(u.hostname) && u.pathname.toLowerCase().includes("apiclick")) {
      const target = u.searchParams.get("url");
      if (target && /^https?:/i.test(target)) return target;
    }
  } catch {
    /* 原样返回 */
  }
  return link;
}

const bingNews: RadarProvider = {
  info: { id: "bingnews", label: "Bing 新闻", description: "Bing 新闻搜索 RSS，中英文都有，返回原文链接", group: "news", available: true, reason: null, minIntervalSec: 600, personalAllowed: true },
  hostKey: "bing.com",
  hostGapMs: 4_000,
  async search({ query, limit, http }) {
    const res = await http.text(`https://www.bing.com/news/search?q=${encodeURIComponent(query)}&format=RSS`);
    if (res.status !== 200) throw new Error(`Bing 新闻返回 HTTP ${res.status}`);
    if (!/^\s*<\?xml|<rss/i.test(res.body.slice(0, 200))) throw new Error("Bing 没有返回 RSS（可能被要求验证）");
    const out: RawItem[] = [];
    for (const it of parseFeed(res.body).items) {
      if (out.length >= limit) break;
      const url = unwrapBingLink(linkOf(it.link));
      const title = cleanText(textOf(it.title), 220);
      if (!title || !/^https?:/i.test(url)) continue;
      out.push({
        externalId: url,
        url,
        title,
        summary: cleanText(textOf(it.description), 400) || null,
        author: textOf(it["News:Source"]) || null,
        publishedAt: parseDate(textOf(it.pubDate)),
        imageUrl: sanitizeImageUrl(textOf(it["News:Image"])),
        tags: ["bingnews"],
        raw: { provider: "bingnews", query },
      });
    }
    return out;
  },
};

type HnHit = { objectID: string; title?: string; url?: string | null; author?: string; created_at?: string; points?: number; num_comments?: number; story_text?: string | null };

const hackerNews: RadarProvider = {
  info: { id: "hn", label: "Hacker News", description: "按发布时间搜索 HN 帖子（Algolia API）", group: "community", available: true, reason: null, minIntervalSec: 300, personalAllowed: true },
  hostKey: "hn.algolia.com",
  hostGapMs: 1_500,
  async search({ query, limit, http }) {
    const res = await http.json<{ hits?: HnHit[] }>(`https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=${Math.min(limit, 50)}`);
    if (res.status !== 200) throw new Error(`HN 返回 HTTP ${res.status}`);
    return (res.data.hits ?? []).filter((h) => h.title).slice(0, limit).map((h) => ({
      externalId: `hn-${h.objectID}`,
      url: h.url && /^https?:/i.test(h.url) ? h.url : `https://news.ycombinator.com/item?id=${h.objectID}`,
      title: cleanText(h.title, 220),
      summary: [`${h.points ?? 0} points · ${h.num_comments ?? 0} comments`, cleanText(h.story_text ?? "", 300)].filter(Boolean).join(" · "),
      author: h.author ?? null,
      publishedAt: parseDate(h.created_at ?? null),
      tags: ["hn"],
      raw: { provider: "hn", query, hn: `https://news.ycombinator.com/item?id=${h.objectID}` },
    }));
  },
};

type GhRepo = { id: number; full_name: string; html_url: string; description: string | null; pushed_at?: string; created_at?: string; stargazers_count?: number; language?: string | null; owner?: { login?: string; avatar_url?: string } };

const githubRepos: RadarProvider = {
  info: {
    id: "github",
    label: "GitHub 仓库",
    description: "按最近更新搜索仓库；配置 GITHUB_TOKEN 后限额从每分钟 10 次提高到 30 次",
    group: "code",
    available: true,
    reason: null,
    minIntervalSec: 900,
    personalAllowed: true,
  },
  hostKey: "api.github.com",
  hostGapMs: config.githubToken ? 2_500 : 7_000,
  async search({ query, limit, http }) {
    const headers: Record<string, string> = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
    if (config.githubToken) headers.authorization = `Bearer ${config.githubToken}`;
    const res = await http.json<{ items?: GhRepo[]; message?: string }>(
      `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=${Math.min(limit, 50)}`,
      { headers },
    );
    if (res.status !== 200) throw new Error(`GitHub 返回 HTTP ${res.status}${res.data?.message ? "：" + res.data.message : ""}`);
    return (res.data.items ?? []).slice(0, limit).map((r) => ({
      externalId: `gh-${r.id}`,
      url: r.html_url,
      title: r.full_name,
      summary: [cleanText(r.description ?? "", 300), `★ ${r.stargazers_count ?? 0}`, r.language ?? ""].filter(Boolean).join(" · "),
      author: r.owner?.login ?? null,
      publishedAt: parseDate(r.pushed_at ?? r.created_at ?? null),
      imageUrl: sanitizeImageUrl(r.owner?.avatar_url),
      tags: ["github", ...(r.language ? [r.language] : [])],
      kindHint: "opensource",
      raw: { provider: "github", query },
    }));
  },
};

const bilibili: RadarProvider = {
  info: { id: "bili", label: "B 站视频", description: "B 站视频关键词搜索（免登录）", group: "video", available: true, reason: null, minIntervalSec: 900, personalAllowed: true },
  hostKey: "bilibili.com",
  hostGapMs: 5_000,
  async search({ query, limit, http, log }) {
    const res = await biliCollector.collect({
      sourceId: "search-bili",
      // 显式清空白名单/黑名单：B 站采集器默认只留「白嫖」类标题，通用搜索不需要
      config: { keywords: [query], titleKeywords: [], excludeKeywords: [], limitPerKeyword: Math.min(limit, 30), dedupeSimilar: true },
      cursor: null,
      maxItems: limit,
      http,
      log,
    });
    return res.items.map((it) => ({ ...it, tags: ["bili", ...(it.tags ?? [])], raw: { ...(it.raw as object), provider: "bili", query } }));
  },
};

function weiboReady(): boolean {
  return Boolean(getCookieSettings().sites.weibo?.cookies?.length);
}

const weibo: RadarProvider = {
  info: { id: "weibo", label: "微博", description: "微博关键词搜索，需要在「数据源运维 → Cookie 托管」配置 weibo 登录态", group: "community", available: true, reason: null, minIntervalSec: 1800, personalAllowed: false },
  hostKey: "weibo.com",
  hostGapMs: 8_000,
  async search({ query, limit, http, log }) {
    if (!weiboReady()) throw new Error("未配置微博 Cookie");
    // 保留默认的营销号/私服黑名单，只关掉「福利白名单」
    const res = await weiboCollector.collect({
      sourceId: "search-weibo",
      config: { keywords: [query], titleKeywords: [], limitPerKeyword: Math.min(limit, 30) },
      cursor: null,
      maxItems: limit,
      http,
      log,
    });
    return res.items.map((it) => ({ ...it, tags: ["weibo"], raw: { ...(it.raw as object), provider: "weibo", query } }));
  },
};

const BUILTIN: RadarProvider[] = [
  googleNews("gnews", "Google 新闻（中文）", "hl=zh-CN&gl=CN&ceid=CN:zh-Hans", "Google 新闻搜索中文版，覆盖面最广；国内网络需配置 HTTPS_PROXY"),
  googleNews("gnews-en", "Google News（English）", "hl=en-US&gl=US&ceid=US:en", "Google News search, US English edition"),
  bingNews,
  hackerNews,
  githubRepos,
  bilibili,
  weibo,
];
const BUILTIN_BY_ID = new Map(BUILTIN.map((p) => [p.info.id, p]));

function withAvailability(p: RadarProvider): RadarProvider {
  if (p.info.id === "weibo" && !weiboReady()) return { ...p, info: { ...p.info, available: false, reason: "未配置微博 Cookie" } };
  return p;
}

function externalProvider(row: ReturnType<typeof listExternalProviders>[number]): RadarProvider {
  const id = `external:${row.provider.id}`;
  const cfg = row.config;
  const urlHint = typeof cfg.baseUrl === "string" && cfg.baseUrl ? cfg.baseUrl : typeof cfg.url === "string" ? cfg.url : "";
  return {
    info: {
      id,
      label: row.provider.label,
      description: "来自「外部检索」插件",
      group: "external",
      available: true,
      reason: null,
      minIntervalSec: 900,
      personalAllowed: true,
    },
    hostKey: hostKeyOf(urlHint.replace("{{query}}", "q"), id),
    hostGapMs: 3_000,
    async search({ query, limit, http, log }) {
      const hits = await row.provider.search({ query, limit, config: cfg, timeoutMs: row.timeoutMs, http, log });
      return hits.slice(0, limit).map((h) => ({
        externalId: h.url,
        url: h.url,
        title: cleanText(h.title, 220),
        summary: [cleanText(h.summary ?? "", 360), h.extractCode ? `提取码 ${h.extractCode}` : "", h.size ?? ""].filter(Boolean).join(" · ") || null,
        author: h.providerLabel,
        publishedAt: parseDate(h.publishedAt ?? null),
        imageUrl: sanitizeImageUrl(h.imageUrl),
        tags: [...(h.tags ?? []).slice(0, 4)],
        raw: { provider: id, query },
      }));
    },
  };
}

/** 当前可选的全部主动搜索源（内置 + 外部检索里已启用的插件）。 */
export function listRadarProviders(): RadarProviderInfo[] {
  const out = BUILTIN.map((p) => withAvailability(p).info);
  try {
    for (const row of listExternalProviders()) out.push(externalProvider(row).info);
  } catch (err) {
    console.error("[radar] 读取外部检索插件失败:", err instanceof Error ? err.message : err);
  }
  return out.map((info) => ({ ...info, personalAllowed: info.personalAllowed && (!isPublicSite || info.id !== "weibo") }));
}

export function getRadarProvider(id: string): RadarProvider | null {
  const builtin = BUILTIN_BY_ID.get(id);
  if (builtin) return withAvailability(builtin);
  if (id.startsWith("external:")) {
    const row = listExternalProviders().find((p) => p.provider.id === id.slice("external:".length));
    return row ? externalProvider(row) : null;
  }
  return null;
}

export function providerLabel(id: string): string {
  return BUILTIN_BY_ID.get(id)?.info.label ?? (id.startsWith("external:") ? (getRadarProvider(id)?.info.label ?? id.slice(9)) : id);
}
