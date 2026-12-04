import { createHash } from "node:crypto";
import { cleanText, parseDate, sanitizeImageUrl } from "../../lib/normalize.ts";
import type { HttpClient } from "../../lib/http.ts";
import type { Metrics } from "../../../shared/types.ts";
import type { RawItem, SearchOptions } from "../types.ts";

/**
 * B 站视频关键词搜索（免登录）。
 *
 * 实测（2026-11/12）：
 * - `x/web-interface/wbi/search/type` 需要 wbi 签名（`w_rid`），签名算法公开、不需要 cookie：
 *   `nav` 接口给出 img_key / sub_key，按固定 MIXIN 表重排后取前 32 位当密钥；
 * - 兜底通道 `x/web-interface/search/all/v2` 同样免登录可用，wbi 失效时自动切换。
 */

const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41,
  13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34,
  44, 52,
];

type WbiKeys = { key: string; at: number };
let cachedKeys: WbiKeys | null = null;
const KEY_TTL_MS = 60 * 60 * 1000;

function pickKey(url: string): string {
  return url.split("/").pop()?.split(".")[0] ?? "";
}

function signQuery(params: Record<string, string | number>, key: string, wts = Math.floor(Date.now() / 1000)): string {
  const entries = [...new URLSearchParams({ ...params, wts: String(wts) } as Record<string, string>).entries()].sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
  );
  const query = entries
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v).replace(/[!'()*]/g, ""))}`)
    .join("&");
  return `${query}&w_rid=${createHash("md5").update(query + key).digest("hex")}`;
}

async function getWbiKey(http: HttpClient): Promise<string | null> {
  if (cachedKeys && Date.now() - cachedKeys.at < KEY_TTL_MS) return cachedKeys.key;
  const res = await http.json<{ code: number; data?: { wbi_img?: { img_url?: string; sub_url?: string } } }>(
    "https://api.bilibili.com/x/web-interface/nav",
    { headers: { referer: "https://www.bilibili.com/" } },
  );
  const wbi = res.data?.data?.wbi_img;
  if (!wbi?.img_url || !wbi?.sub_url) return null;
  const raw = pickKey(wbi.img_url) + pickKey(wbi.sub_url);
  const key = MIXIN.map((i) => raw[i] ?? "").join("").slice(0, 32);
  if (!key) return null;
  cachedKeys = { key, at: Date.now() };
  return key;
}

type BiliItem = Record<string, unknown>;

function num(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && /^[0-9]+$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function toRawItem(it: BiliItem): RawItem | null {
  const bvid = typeof it.bvid === "string" ? it.bvid : "";
  const arcurl = typeof it.arcurl === "string" ? it.arcurl : "";
  const url = bvid ? `https://www.bilibili.com/video/${bvid}` : arcurl ? arcurl.replace(/^http:/, "https:") : "";
  const title = cleanText(String(it.title ?? "").replace(/<[^>]+>/g, ""), 200);
  if (!title || !url) return null;
  const pic = typeof it.pic === "string" ? it.pic : "";
  const metrics: Metrics = {};
  const views = num(it.play);
  const comments = num(it.review);
  const likes = num(it.like);
  const collects = num(it.favorites);
  if (views !== undefined) metrics.views = views;
  if (comments !== undefined) metrics.comments = comments;
  if (likes !== undefined) metrics.likes = likes;
  if (collects !== undefined) metrics.collects = collects;
  return {
    url,
    title,
    summary: cleanText(String(it.description ?? ""), 600) || null,
    author: typeof it.author === "string" ? it.author : null,
    siteName: "哔哩哔哩",
    publishedAt: parseDate(typeof it.pubdate === "number" ? it.pubdate : null),
    imageUrl: pic ? sanitizeImageUrl(pic.startsWith("//") ? `https:${pic}` : pic) : null,
    platform: "video",
    metrics,
    raw: { bvid, aid: it.aid ?? it.id ?? null, duration: it.duration ?? null, typename: it.typename ?? null },
  };
}

export async function searchBili(http: HttpClient, opts: SearchOptions): Promise<RawItem[]> {
  const keyword = opts.query;
  const problems: string[] = [];
  let list: BiliItem[] = [];
  const wbiKey = await getWbiKey(http).catch(() => null);
  if (wbiKey) {
    try {
      // order=pubdate：按发布时间排序，舆情更关心最新内容
      const qs = signQuery({ search_type: "video", keyword, page: 1, order: "pubdate" }, wbiKey);
      const res = await http.json<{ code: number; message?: string; data?: { result?: BiliItem[] } }>(
        `https://api.bilibili.com/x/web-interface/wbi/search/type?${qs}`,
        { headers: { referer: "https://www.bilibili.com/" } },
      );
      if (res.data?.code === 0) list = res.data.data?.result ?? [];
      else problems.push(`wbi: code=${res.data?.code} ${res.data?.message ?? ""}`);
    } catch (err) {
      problems.push(`wbi: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    problems.push("wbi 密钥获取失败");
  }
  if (!list.length) {
    try {
      const res = await http.json<{ code: number; data?: { result?: Array<{ result_type?: string; data?: BiliItem[] }> } }>(
        `https://api.bilibili.com/x/web-interface/search/all/v2?keyword=${encodeURIComponent(keyword)}&page=1`,
        { headers: { referer: "https://www.bilibili.com/" } },
      );
      if (res.data?.code === 0) {
        const groups = res.data.data?.result ?? [];
        list = groups.find((g) => g.result_type === "video")?.data ?? [];
      } else {
        problems.push(`legacy: code=${res.data?.code}`);
      }
    } catch (err) {
      problems.push(`legacy: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!list.length && problems.length) throw new Error("B 站搜索失败：" + problems.join("；"));
  const out: RawItem[] = [];
  const seen = new Set<string>();
  for (const it of list) {
    if (out.length >= opts.limit) break;
    const raw = toRawItem(it);
    if (!raw || seen.has(raw.url)) continue;
    seen.add(raw.url);
    out.push(raw);
  }
  opts.log(`B 站「${keyword}」${list.length} 条`);
  return out;
}

/** 供测试使用 */
export const __biliInternals = { signQuery, toRawItem, resetKeyCache: () => (cachedKeys = null) };
