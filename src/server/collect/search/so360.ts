/**
 * 360 新闻搜索（news.so.com）。
 *
 * 实测（2026-12，国内网络，免登录）：
 *   - /ns?q=<词>&rank=pdate 按时间倒序，每页 10 条，pn=2 翻页；
 *   - 支持 site: 限定域名，例如「九寨沟 site:scol.com.cn」只返回四川在线的报道；
 *   - 每条结果是 li.res-list：data-url 是原文链接，a[title] 是完整标题，p.summary 摘要，
 *     cite.sitename 媒体名，.time 发布时间（「3小时前」「2026-10-28 12:22」）。
 * 请求过密会被要求验证，所以调度器对它保持 4 秒以上的间隔。
 */
import { parse } from "node-html-parser";
import type { HttpClient } from "../../lib/http.ts";
import { cleanText, decodeEntities, sanitizeImageUrl } from "../../lib/normalize.ts";
import { parseLooseDate } from "../extract.ts";
import type { RawItem, SearchOptions } from "../types.ts";

export type So360Config = {
  /** 限定的媒体域名，留空搜全网 */
  sites?: string[];
  /** 每个搜索词翻几页（每页 10 条），默认按需要的条数计算 */
  pages?: number;
};

const DROP_PARAMS = new Set(["sign", "cota", "kuai_so", "refer_scene", "src", "srcg"]);

/** 去掉 360 给链接追加的跟踪参数，让同一篇报道去重时能对上。 */
export function cleanSo360Url(raw: string): string {
  try {
    const u = new URL(raw);
    for (const key of [...u.searchParams.keys()]) if (DROP_PARAMS.has(key.toLowerCase())) u.searchParams.delete(key);
    return u.toString();
  } catch {
    return raw;
  }
}

export function parseSo360(html: string, now = new Date()): RawItem[] {
  const root = parse(html, { comment: false, blockTextElements: { script: false, style: false, noscript: false } });
  const out: RawItem[] = [];
  const seen = new Set<string>();
  for (const li of root.querySelectorAll("li.res-list")) {
    const a = li.querySelector("a[title]") ?? li.querySelector("a[href]");
    const href = li.getAttribute("data-url") || a?.getAttribute("href") || "";
    if (!/^https?:\/\//i.test(href)) continue;
    const url = cleanSo360Url(decodeEntities(href));
    if (seen.has(url)) continue;
    const title = cleanText(decodeEntities(a?.getAttribute("title") ?? ""), 200) || cleanText(li.querySelector("h3")?.text ?? "", 200);
    if (!title) continue;
    seen.add(url);
    const img = li.querySelector("img")?.getAttribute("src") ?? null;
    out.push({
      url,
      title,
      summary: cleanText(li.querySelector(".summary")?.text ?? "", 400) || null,
      siteName: cleanText(li.querySelector("cite.sitename")?.text ?? li.querySelector(".sitename")?.text ?? "", 60) || null,
      publishedAt: parseLooseDate(cleanText(li.querySelector(".time")?.text ?? "", 40), now),
      imageUrl: sanitizeImageUrl(img),
      platform: "news",
      raw: { via: "so360" },
    });
  }
  return out;
}

function looksBlocked(html: string): boolean {
  return /安全验证|antispider|验证码|访问异常|请完成验证/.test(html.slice(0, 20_000));
}

export function so360Url(query: string, site: string | null, page: number): string {
  const q = site ? `${query} site:${site}` : query;
  const params = new URLSearchParams({ q, rank: "pdate" });
  if (page > 1) params.set("pn", String(page));
  return `https://news.so.com/ns?${params.toString()}`;
}

export async function searchSo360(http: HttpClient, cfg: So360Config, opts: SearchOptions): Promise<RawItem[]> {
  const sites = (cfg.sites ?? []).map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^www\./, "")).filter(Boolean);
  const targets: (string | null)[] = sites.length ? sites : [null];
  // 限定域名时每个站点结果少，一页足够；全网搜索按需要的条数翻页（最多 3 页）
  const pages = Math.min(Math.max(cfg.pages ?? (sites.length ? 1 : Math.ceil(opts.limit / 10)), 1), 3);
  const out: RawItem[] = [];
  const seen = new Set<string>();
  const problems: string[] = [];
  let okRequests = 0;
  for (const site of targets) {
    for (let page = 1; page <= pages; page += 1) {
      const url = so360Url(opts.query, site, page);
      try {
        const res = await http.text(url, { headers: { referer: "https://news.so.com/" } });
        if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
        const items = parseSo360(res.body);
        if (!items.length && looksBlocked(res.body)) throw new Error("360 要求验证，可能请求过于频繁");
        okRequests += 1;
        let fresh = 0;
        for (const it of items) {
          if (seen.has(it.url)) continue;
          seen.add(it.url);
          out.push(it);
          fresh += 1;
        }
        opts.log(`360 ${site ?? "全网"} 第${page}页 ${items.length} 条`);
        if (items.length < 10 || !fresh) break;
      } catch (err) {
        problems.push(`${site ?? "全网"}: ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
    }
  }
  if (!okRequests && problems.length) throw new Error(problems.join("；"));
  return out.slice(0, sites.length ? opts.limit * sites.length : opts.limit);
}
