import { cleanText, parseDate, sanitizeImageUrl } from "../../lib/normalize.ts";
import type { HttpClient } from "../../lib/http.ts";
import type { Metrics } from "../../../shared/types.ts";
import type { RawItem, SearchOptions } from "../types.ts";

/**
 * 微博关键词搜索（PC 端 ajax 接口，要带 weibo.com 的 Cookie）。
 *
 * 实测（2026-11/12）：
 * - `weibo.com/ajax/statuses/search?q=<词>&page=1` → `statuses[]` 每页约 50 条，按时间倒序；
 * - 移动端 `m.weibo.cn` 的接口不认 PC 端 Cookie（会跳访客登录），所以只走 PC ajax；
 * - Cookie 需含 SUB；没有 Cookie 或失效时接口返回 `{"ok":-100,"url":"…/login.php…"}`，要重新粘贴；
 * - 2026-12 实测访客 Cookie（没登录账号）目前也能搜到，但随时可能被限制，所以仍建议用登录后的 Cookie。
 *   登录身份的检查见 weibo-account.ts。
 *
 * 微博没有标题：取正文第一句当标题，全文放摘要。
 * 营销号会把同一段文案转几十遍：按正文指纹合并，只留互动量最高的一条。
 */

type Status = Record<string, unknown>;

function textOf(s: Status): string {
  return cleanText(String(s.text_raw ?? s.text ?? ""), 1000);
}

export function weiboTitle(text: string): string {
  const cut = text.split(/[。！!？?\n]/)[0] ?? text;
  const t = cut.trim();
  return (t.length >= 6 ? t : text).slice(0, 100);
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function toRawItem(s: Status): RawItem | null {
  const mid = String(s.mid ?? s.idstr ?? s.id ?? "");
  const mblogid = typeof s.mblogid === "string" ? s.mblogid : "";
  const user = (s.user ?? {}) as Record<string, unknown>;
  const uid = String(user.idstr ?? user.id ?? "");
  if (!mid) return null;
  const text = textOf(s);
  if (!text) return null;
  const url = uid && mblogid ? `https://weibo.com/${uid}/${mblogid}` : `https://m.weibo.cn/detail/${mid}`;
  const picIds = Array.isArray(s.pic_ids) ? (s.pic_ids as string[]) : [];
  const pageInfo = (s.page_info ?? {}) as Record<string, unknown>;
  const pagePic = typeof pageInfo.page_pic === "string" ? pageInfo.page_pic : "";
  const imageUrl = picIds[0] ? `https://wx1.sinaimg.cn/large/${picIds[0]}.jpg` : /^https?:\/\//.test(pagePic) ? pagePic : "";
  const metrics: Metrics = {};
  const likes = num(s.attitudes_count);
  const shares = num(s.reposts_count);
  const comments = num(s.comments_count);
  if (likes !== undefined) metrics.likes = likes;
  if (shares !== undefined) metrics.shares = shares;
  if (comments !== undefined) metrics.comments = comments;
  // 阅读 / 播放：视频博文的播放量（media_info.online_users_number），部分接口带 reads_count
  const media = (pageInfo.media_info ?? {}) as Record<string, unknown>;
  const views = num(s.reads_count) ?? num(media.online_users_number) ?? parsePlays(pageInfo.play_count ?? media.play_count);
  if (views !== undefined) metrics.views = views;
  return {
    url,
    title: weiboTitle(text),
    summary: text,
    author: typeof user.screen_name === "string" ? user.screen_name : null,
    siteName: "微博",
    publishedAt: parseDate(typeof s.created_at === "string" ? s.created_at : null),
    imageUrl: imageUrl ? sanitizeImageUrl(imageUrl) : null,
    platform: "weibo",
    metrics,
    raw: { mid, mblogid, region: typeof s.region_name === "string" ? s.region_name : null, verified: user.verified ?? null },
  };
}

/** 「12万次播放」「3.4万」「1234」→ 数字 */
function parsePlays(v: unknown): number | undefined {
  if (typeof v === "number") return num(v);
  if (typeof v !== "string") return undefined;
  const m = /([\d.]+)\s*(万|亿)?/.exec(v);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] === "亿" ? 1e8 : m[2] === "万" ? 1e4 : 1);
  return Number.isFinite(n) ? Math.round(n) : undefined;
}

/** 正文指纹：去掉表情/话题符号与空白后的前 40 字 */
function fingerprint(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]/gu, "").slice(0, 40).toLowerCase();
}

function engagement(it: RawItem): number {
  const m = it.metrics ?? {};
  return (m.likes ?? 0) + (m.shares ?? 0) + (m.comments ?? 0);
}

type SearchResponse = { ok?: number; statuses?: Status[]; total_number?: number; msg?: string };

export async function searchWeibo(http: HttpClient, cookie: string, opts: SearchOptions): Promise<RawItem[]> {
  if (!cookie) throw new Error("未配置微博 Cookie（在「系统设置 → 平台账号」粘贴 weibo.com 登录后的 Cookie）");
  const res = await http.json<SearchResponse>(`https://weibo.com/ajax/statuses/search?q=${encodeURIComponent(opts.query)}&page=1`, {
    headers: {
      cookie,
      referer: "https://weibo.com/",
      accept: "application/json, text/plain, */*",
      "x-requested-with": "XMLHttpRequest",
    },
  }).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    // 登录失效时接口会返回登录页 HTML，JSON 解析失败
    throw new Error(/invalid JSON/i.test(msg) ? "微博 Cookie 已失效，请重新粘贴" : msg);
  });
  if (res.data?.ok === -100) throw new Error("微博 Cookie 已失效（接口要求重新登录），请重新粘贴");
  if (res.data?.ok !== 1) throw new Error(`微博搜索失败：${res.data?.msg ?? "ok=" + String(res.data?.ok)}（Cookie 可能已失效）`);
  const list = res.data.statuses ?? [];
  const byId = new Map<string, RawItem>();
  for (const s of list) {
    const raw = toRawItem(s);
    if (raw && !byId.has(raw.url)) byId.set(raw.url, raw);
  }
  const ranked = [...byId.values()].sort((a, b) => engagement(b) - engagement(a));
  const kept: RawItem[] = [];
  const prints = new Set<string>();
  for (const it of ranked) {
    const fp = fingerprint(it.summary ?? it.title);
    if (fp && prints.has(fp)) continue;
    if (fp) prints.add(fp);
    kept.push(it);
  }
  opts.log(`微博「${opts.query}」共 ${res.data.total_number ?? "?"} 条，本页 ${list.length}，合并后 ${kept.length}`);
  return kept.slice(0, opts.limit);
}

/** 供测试使用 */
export const __weiboInternals = { toRawItem, fingerprint };
