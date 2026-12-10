/**
 * DeepSeek Search / Fetch API（https://api-docs.deepseek.com/guides/search.md）。
 *
 *   POST https://api.deepseek.com/v1/tools/search  { query, count(1-50), need_content }
 *     → { results: [{ title, url, snippet, summary, content, site_name, date, rerank_score, authority }] }
 *   POST https://api.deepseek.com/v1/tools/fetch   { url } → { title, content(Markdown) }
 *
 * query 最长 128 个字符，支持 site:（多个用 OR 连接）、after:YYYY-MM-DD 等操作符。
 * 只有返回非空结果的请求才计费（2026-12 官网价格：每千次 5 元 / 0.75 美元），调用次数记进 AI 用量统计。
 */
import type { Platform } from "../../../shared/types.ts";
import type { RawItem, SearchOptions } from "../types.ts";
import { CONTENT_MAX } from "../../lib/article.ts";
import { recordAiUsage } from "../../ai/usage.ts";

export const DEEPSEEK_API = "https://api.deepseek.com";
const QUERY_MAX = 128;

export type DeepseekSearchConfig = {
  sites?: string[];
  /** 只要最近几天发布的内容（after: 操作符），0 = 不限 */
  days?: number;
  /** 是否让接口直接返回正文（省去再抓详情页） */
  needContent?: boolean;
};

type SearchResult = {
  title?: string;
  url?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  site_name?: string | null;
  date?: string | null;
  rerank_score?: number;
  authority?: number;
};

export function platformOfUrl(url: string): Platform {
  let host = "";
  let path = "";
  try {
    const u = new URL(url);
    host = u.hostname.toLowerCase();
    path = u.pathname;
  } catch {
    return "web";
  }
  if (/(^|\.)weibo\.(com|cn)$/.test(host)) return "weibo";
  if (host === "mp.weixin.qq.com") return "wechat";
  if (host === "channels.weixin.qq.com" || host === "finder.video.qq.com") return "channels";
  if (/(^|\.)douyin\.com$/.test(host) || /(^|\.)iesdouyin\.com$/.test(host)) return "douyin";
  if (/(^|\.)xiaohongshu\.com$/.test(host) || /(^|\.)xhslink\.com$/.test(host)) return "xhs";
  if (/(^|\.)(kuaishou\.com|gifshow\.com|chenzhongtech\.com|kwai\.com)$/.test(host)) return "kuaishou";
  if (/(^|\.)(toutiao\.com|toutiaoapi\.com|toutiaocdn\.com)$/.test(host)) return "toutiao";
  if (/(^|\.)(bilibili\.com|b23\.tv|ixigua\.com|youku\.com|haokan\.baidu\.com)$/.test(host)) return "video";
  // 自媒体号：百家号、搜狐号、网易号、大风号、企鹅号、大鱼号
  if (host === "baijiahao.baidu.com" || host === "mbd.baidu.com" || host === "mp.sohu.com" || host === "ishare.ifeng.com" || host === "om.qq.com" || /(^|\.)uc\.cn$/.test(host)) return "selfmedia";
  if ((host === "www.sohu.com" || host === "m.sohu.com") && path.startsWith("/a/")) return "selfmedia";
  if ((host === "www.163.com" || host === "m.163.com") && path.startsWith("/dy/")) return "selfmedia";
  // 报纸电子版
  if (/^(paper|epaper|szb|dzb|e)\./.test(host) || /(^|\.)epaper\./.test(host) || host === "paper.people.com.cn") return "paper";
  if (/(^|\.)zhihu\.com$/.test(host)) return "qa";
  if (/(^|\.)(tieba\.baidu\.com|douban\.com|mafengwo\.cn|tianya\.cn|hupu\.com)$/.test(host)) return "forum";
  // 投诉、问政平台：黑猫投诉、人民网领导留言板
  if (host === "tousu.sina.com.cn" || host === "tousu.sina.cn" || host === "liuyan.people.com.cn") return "complaint";
  return "news";
}

function isoDaysAgo(days: number, now = new Date()): string {
  const d = new Date(now.getTime() - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

/** 把搜索词、站点限定、日期限定拼成不超过 128 字的查询；站点太多时拆成多条。 */
export function buildDeepseekQueries(query: string, cfg: DeepseekSearchConfig, now = new Date()): string[] {
  const suffix = cfg.days && cfg.days > 0 ? ` after:${isoDaysAgo(cfg.days, now)}` : "";
  const base = query.trim().slice(0, QUERY_MAX - suffix.length);
  const sites = (cfg.sites ?? []).map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "")).filter(Boolean);
  if (!sites.length) return [base + suffix];
  const out: string[] = [];
  let group: string[] = [];
  const render = (g: string[]) => `${base} ${g.map((s) => `site:${s}`).join(" OR ")}${suffix}`;
  for (const site of sites) {
    if (group.length && render([...group, site]).length > QUERY_MAX) {
      out.push(render(group));
      group = [];
    }
    group.push(site);
  }
  if (group.length) out.push(render(group));
  return out.filter((q) => q.length <= QUERY_MAX);
}

async function postJson<T>(path: string, apiKey: string, body: unknown, timeoutMs: number, fetchImpl: typeof fetch): Promise<T> {
  const res = await fetchImpl(DEEPSEEK_API + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).slice(0, 160);
    const hint =
      res.status === 401 ? "DeepSeek 密钥无效" : res.status === 402 ? "DeepSeek 账户余额不足" : res.status === 429 ? "DeepSeek 请求过于频繁" : `DeepSeek 返回 HTTP ${res.status}`;
    throw new Error(text ? `${hint}：${text}` : hint);
  }
  return (await res.json()) as T;
}

export async function searchDeepseek(
  apiKey: string,
  cfg: DeepseekSearchConfig,
  opts: SearchOptions,
  fetchImpl: typeof fetch = fetch,
): Promise<RawItem[]> {
  if (!apiKey) throw new Error("未配置 DeepSeek 密钥（在「系统设置 → AI 模型」选择 DeepSeek 并填写密钥）");
  const out: RawItem[] = [];
  const seen = new Set<string>();
  for (const q of buildDeepseekQueries(opts.query, cfg)) {
    let data: { results?: SearchResult[] };
    try {
      data = await postJson<{ results?: SearchResult[] }>(
        "/v1/tools/search",
        apiKey,
        { query: q, count: Math.min(Math.max(opts.limit, 1), 50), need_content: cfg.needContent !== false },
        45_000,
        fetchImpl,
      );
    } catch (err) {
      recordAiUsage({ purpose: "search", model: "deepseek", ok: false });
      throw err;
    }
    const results = data.results ?? [];
    // 只有返回了结果的请求才计费
    recordAiUsage({ purpose: "search", model: "deepseek", ok: true, billable: results.length > 0 });
    opts.log(`DeepSeek「${q}」${results.length} 条`);
    for (const r of results) {
      const url = String(r.url ?? "").trim();
      const title = String(r.title ?? "").trim();
      if (!/^https?:\/\//i.test(url) || !title || seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        title: title.slice(0, 200),
        summary: String(r.summary || r.snippet || "").slice(0, 800) || null,
        content: r.content ? String(r.content).slice(0, CONTENT_MAX) : null,
        siteName: r.site_name ?? null,
        publishedAt: r.date ? new Date(r.date).toISOString() : null,
        platform: platformOfUrl(url),
        raw: { via: "deepseek", rerank: r.rerank_score ?? null, authority: r.authority ?? null },
      });
    }
  }
  return out;
}

/** 把 Markdown 粗略转成纯文本（去掉图片、链接地址与标题符号）。 */
export function markdownToText(md: string): string {
  return md
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/[*_`>]{1,3}/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export async function fetchDeepseek(apiKey: string, url: string, fetchImpl: typeof fetch = fetch): Promise<{ title: string; content: string }> {
  let data: { title?: string; content?: string };
  try {
    data = await postJson<{ title?: string; content?: string }>("/v1/tools/fetch", apiKey, { url }, 45_000, fetchImpl);
  } catch (err) {
    recordAiUsage({ purpose: "fetch", model: "deepseek", ok: false });
    throw err;
  }
  // 返回了页面内容才计费
  recordAiUsage({ purpose: "fetch", model: "deepseek", ok: true, billable: Boolean(String(data.content ?? "").trim()) });
  return { title: String(data.title ?? ""), content: markdownToText(String(data.content ?? "")).slice(0, CONTENT_MAX) };
}
